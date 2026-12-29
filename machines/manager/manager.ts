// The lifecycle of remote execution environments, in the four steps of OpenCode's `WorkspaceProvider`:
//
//   create    get or make the resource (a VM, a container, a sandbox) and hand it a join string
//   connect   make its worker run and reach the server, then wait until the server sees it online
//   suspend   stop paying for it while keeping what `connect` needs to bring it back
//   destroy   release it and forget the machine on the server
//
// What each step does is configuration: commands and HTTP requests (see actions.ts). The state file records each
// environment's binding. Every change to it is made under a lock file, so two operations at once cannot lose one.

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { acquireLock } from "../../core/grants-io"
import { runCommand, runSteps, type Binding, type ExecRunner, type Steps, type Vars } from "./actions"
import { MachinesError } from "./errors"

export interface Provider {
  readonly create?: Steps
  readonly connect?: Steps
  readonly suspend?: Steps
  readonly destroy?: Steps
  /** How long `connect` waits for the server to report the machine online. */
  readonly onlineTimeoutMs?: number
  /** Values every environment of this provider starts with, under `{{vars.<key>}}`. */
  readonly vars?: Readonly<Record<string, unknown>>
}

export interface MachinesConfig {
  readonly server: {
    /** The OpenCode server's HTTP address, as this manager reaches it. */
    readonly url: string
    readonly username?: string
    /** The server password: a literal, `{ "env": "NAME" }` or `{ "file": "path" }`. */
    readonly password?: string | { readonly env: string } | { readonly file: string }
    /** The WebSocket address a worker dials, when it differs from `url` (a tunnel, a public hostname). */
    readonly linkUrl?: string
  }
  readonly providers: Readonly<Record<string, Provider>>
  readonly environments?: Readonly<
    Record<string, { readonly provider: string; readonly vars?: Readonly<Record<string, unknown>> }>
  >
}

export type Phase = "created" | "connected" | "suspended"

export interface Entry {
  readonly provider: string
  readonly binding: Binding
  readonly phase: Phase
}

interface State {
  readonly version: 1
  readonly environments: Record<string, Entry>
}

export interface MachineInfo {
  readonly id: string
  readonly status: { readonly type: "unpaired" | "offline" | "online" | "incompatible" }
}

export interface EnvironmentRow {
  readonly name: string
  readonly provider: string
  readonly phase: Phase
  /** What the server says of the machine: `absent` when the server does not know it. */
  readonly machine: string
  readonly binding: Binding
}

export interface UpResult {
  readonly name: string
  readonly provider: string
  readonly phase: "connected"
  readonly binding: Binding
}

export interface ManagerOptions {
  readonly config: MachinesConfig
  /** The directory relative paths in the configuration start from. `{{root}}` in a template is this. */
  readonly root: string
  /** The absolute path of the built worker. `{{workerPath}}` in a template is this, so a provider can copy it to a host. */
  readonly workerPath: string
  /** Where `state.json` lives. Default: `<root>/.apex-machines`. Its mode is kept at 0700. */
  readonly stateDir?: string
  /** The environment variables steps and the server password are read from. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof fetch
  readonly exec?: ExecRunner
  readonly clock?: () => number
  /** Applied to every text that leaves the library in an error, after the secret values are removed. */
  readonly redact?: (text: string) => string
  /** Progress lines. Silent by default: the library writes nothing to the console. */
  readonly logger?: (message: string) => void
  /** Runs `run` while holding the lock of `file`, and throws when it cannot be held. Default: a lock file next to it. */
  readonly lock?: <T>(file: string, run: () => T) => T
}

export interface Manager {
  /** Every environment this manager knows, with what the server says of its machine. */
  list(): Promise<EnvironmentRow[]>
  /** Brings `name` up: creates it on first use, then connects it and waits until the server sees it online. */
  up(name: string, options?: { readonly provider?: string; readonly rejoin?: boolean }): Promise<UpResult>
  suspend(name: string): Promise<void>
  destroy(name: string): Promise<void>
}

const MACHINE_NAME = /^[a-z][a-z0-9-]{1,62}$/
const LINK_PATH = "/api/experimental/machine/link"
const LOCK_WAIT_MS = 15_000
const DEFAULT_ONLINE_TIMEOUT_MS = 120_000
const API_TIMEOUT_MS = 30_000
const POLL_MS = 500

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const checkMachineName = (name: string) => {
  if (!MACHINE_NAME.test(name) || name === "local")
    throw new MachinesError(
      "invalid-name",
      `${JSON.stringify(name)} is not a machine name: lowercase letters, digits and hyphens, starting with a letter, 2 to 63 characters, and not "local"`,
    )
}

export const loadMachinesConfig = (file: string): MachinesConfig => {
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (cause) {
    throw new MachinesError("config", `cannot read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  if (!isRecord(parsed) || !isRecord(parsed.server) || typeof parsed.server.url !== "string")
    throw new MachinesError("config", `${file}: "server.url" is required`)
  if (!isRecord(parsed.providers)) throw new MachinesError("config", `${file}: "providers" is required`)
  return parsed as unknown as MachinesConfig
}

const defaultLock = <T>(file: string, run: () => T): T => {
  const release = acquireLock(file, LOCK_WAIT_MS)
  if (!release) throw new MachinesError("state-locked", "the machine state is locked by another process; try again")
  try {
    return run()
  } finally {
    release()
  }
}

class MachineManager implements Manager {
  private readonly stateDir: string
  private readonly env: Readonly<Record<string, string | undefined>>
  private readonly fetchImpl: typeof fetch
  private readonly exec: ExecRunner
  private readonly clock: () => number
  private readonly redact: (text: string) => string
  private readonly logger: (message: string) => void
  private readonly lock: <T>(file: string, run: () => T) => T
  /** The operations on each name run one after the other in this process. */
  private readonly queues = new Map<string, Promise<void>>()

  constructor(private readonly options: ManagerOptions) {
    this.stateDir = options.stateDir ?? path.join(options.root, ".apex-machines")
    this.env = options.env ?? process.env
    this.fetchImpl = options.fetch ?? fetch
    this.exec = options.exec ?? runCommand
    this.clock = options.clock ?? Date.now
    this.redact = options.redact ?? ((text) => text)
    this.logger = options.logger ?? (() => {})
    this.lock = options.lock ?? defaultLock
  }

  // -- state ----------------------------------------------------------------------------------------------------------

  private stateFile() {
    return path.join(this.stateDir, "state.json")
  }

  private ensureStateDir() {
    // The folder may already exist with looser permissions: its mode is set on every write, not only on creation.
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(this.stateDir, 0o700)
  }

  private readState(): State {
    const file = this.stateFile()
    let text: string
    try {
      text = fs.readFileSync(file, "utf8")
    } catch (cause) {
      if (isRecord(cause) && cause.code === "ENOENT") return { version: 1, environments: {} }
      throw new MachinesError("state", `cannot read ${file}`)
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed) || !isRecord(parsed.environments)) throw new Error("not a state file")
      return parsed as unknown as State
    } catch {
      throw new MachinesError("state", `${file} is not a machine state file; move it aside to start again`)
    }
  }

  /** Reads, changes and writes the state under the lock, so a concurrent change is never overwritten. */
  private updateEntry(name: string, entry: Entry | undefined) {
    this.ensureStateDir()
    this.lock(this.stateFile(), () => {
      const state = this.readState()
      const environments: Record<string, Entry> = { ...state.environments }
      if (entry) environments[name] = entry
      else delete environments[name]
      const file = this.stateFile()
      // A binding may hold whatever a provider's API returned, so the file is as private as a credential.
      const temporary = `${file}.${randomUUID()}.tmp`
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, environments }, null, 2) + "\n", { mode: 0o600 })
      fs.renameSync(temporary, file)
    })
  }

  // -- the OpenCode server --------------------------------------------------------------------------------------------

  private password(): string | undefined {
    const password = this.options.config.server.password
    if (password === undefined || typeof password === "string") return password
    if ("env" in password) {
      const value = this.env[password.env]
      if (!value) throw new MachinesError("password", `the server password is read from $${password.env}, which is not set`)
      return value
    }
    try {
      return fs.readFileSync(path.resolve(this.options.root, password.file), "utf8").trim()
    } catch {
      throw new MachinesError("password", `the server password file ${password.file} cannot be read`)
    }
  }

  /** Removes the server password from a text that leaves the library. */
  private safe(text: string) {
    let out = text
    try {
      const password = this.password()
      if (password) out = out.split(password).join("[redacted]")
    } catch {}
    return this.redact(out)
  }

  private async api<A>(method: string, route: string, body?: unknown, allow: ReadonlyArray<number> = []): Promise<A> {
    const password = this.password()
    const url = new URL(route, this.options.config.server.url)
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          ...(password === undefined
            ? {}
            : {
                authorization: `Basic ${Buffer.from(`${this.options.config.server.username ?? "opencode"}:${password}`).toString("base64")}`,
              }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      })
    } catch (cause) {
      throw new MachinesError(
        "server",
        `cannot reach the OpenCode server at ${url.origin}: ${this.safe(cause instanceof Error ? cause.message : String(cause))}`,
      )
    }
    const text = await response.text()
    if (allow.includes(response.status)) return undefined as A
    if (!response.ok) {
      const detail = (() => {
        try {
          const parsed: unknown = JSON.parse(text)
          return isRecord(parsed) && typeof parsed.message === "string" ? parsed.message : text
        } catch {
          return text
        }
      })()
      if (response.status === 403)
        throw new MachinesError(
          "server",
          `the OpenCode server refused: ${this.safe(detail)}. Machines are experimental: start it with OPENCODE_FLAGS=machines.`,
        )
      throw new MachinesError("server", `the OpenCode server answered ${response.status} to ${method} ${route}: ${this.safe(detail)}`)
    }
    return (text ? JSON.parse(text) : undefined) as A
  }

  private machines = async () => (await this.api<{ data: ReadonlyArray<MachineInfo> }>("GET", "/api/experimental/machine")).data

  /** The address a worker dials: `server.linkUrl`, or the server's own URL as a WebSocket one. */
  linkUrl() {
    const { linkUrl, url } = this.options.config.server
    if (linkUrl) return linkUrl
    const link = new URL(LINK_PATH, url)
    link.protocol = link.protocol === "https:" ? "wss:" : "ws:"
    return link.href
  }

  private async invite(name: string, replace: boolean) {
    const invite = await this.api<{ data: { join: string; expires: number } }>("POST", "/api/experimental/machine", {
      name,
      reach: [{ type: "url", url: this.linkUrl() }],
      ...(replace ? { replace: true } : {}),
    })
    return invite.data.join
  }

  private async waitOnline(name: string, timeoutMs: number) {
    const deadline = this.clock() + timeoutMs
    while (true) {
      const status = (await this.machines()).find((machine) => machine.id === name)?.status.type
      if (status === "online") return
      if (status === "incompatible")
        throw new MachinesError("incompatible", `the server refuses ${name}'s worker as incompatible; update the worker or the server`)
      if (this.clock() >= deadline)
        throw new MachinesError(
          "offline-timeout",
          `${name} is ${status ?? "unknown to the server"} after ${timeoutMs} ms; check the worker's log on that host`,
        )
      await sleep(POLL_MS)
    }
  }

  // -- lifecycle ------------------------------------------------------------------------------------------------------

  private resolve(name: string, requested?: string) {
    const entry = this.readState().environments[name]
    const providerName = entry?.provider ?? requested ?? this.options.config.environments?.[name]?.provider
    if (!providerName)
      throw new MachinesError(
        "no-provider",
        `no provider for ${name}: pass a provider name, or list it under "environments" in the configuration`,
      )
    if (entry && requested !== undefined && requested !== entry.provider)
      throw new MachinesError(
        "provider-mismatch",
        `${name} already exists on provider ${entry.provider}; destroy it before moving it to ${requested}`,
      )
    const provider = this.options.config.providers[providerName]
    if (!provider) throw new MachinesError("unknown-provider", `provider ${providerName} is not in the configuration`)
    return { providerName, provider, entry }
  }

  private vars(name: string, provider: Provider, binding: Binding, join?: string): Vars & { readonly binding: Binding } {
    return {
      name,
      root: this.options.root,
      workerPath: this.options.workerPath,
      serverUrl: this.options.config.server.url,
      linkUrl: this.linkUrl(),
      env: this.env,
      vars: { ...provider.vars, ...this.options.config.environments?.[name]?.vars },
      binding,
      ...(join === undefined ? {} : { join }),
    }
  }

  private steps(steps: Steps | undefined, vars: Vars & { readonly binding: Binding }) {
    return runSteps(steps, vars, { fetch: this.fetchImpl, exec: this.exec, redact: (text) => this.safe(text) })
  }

  /** Runs `run` after the operations already queued on `name`, so one name is never in two operations at once. */
  private serial<T>(name: string, run: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(name) ?? Promise.resolve()
    const next = previous.then(run, run)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(name, tail)
    void tail.then(() => {
      if (this.queues.get(name) === tail) this.queues.delete(name)
    })
    return next
  }

  async up(name: string, options: { readonly provider?: string; readonly rejoin?: boolean } = {}): Promise<UpResult> {
    checkMachineName(name)
    return this.serial(name, async () => {
      const { providerName, provider, entry } = this.resolve(name, options.provider)
      let binding: Binding = entry?.binding ?? {}
      let join: string | undefined
      if (!entry) {
        join = await this.invite(name, false)
        this.logger(`${name}: creating on ${providerName}`)
        // Idempotent by contract: a create that is retried after a crash adopts what the first one made.
        binding = await this.steps(provider.create, this.vars(name, provider, binding, join))
        this.updateEntry(name, { provider: providerName, binding, phase: "created" })
      } else if (options.rejoin) {
        join = await this.invite(name, true)
      }
      this.logger(`${name}: connecting`)
      binding = await this.steps(provider.connect, this.vars(name, provider, binding, join))
      this.updateEntry(name, { provider: providerName, binding, phase: "created" })
      await this.waitOnline(name, provider.onlineTimeoutMs ?? DEFAULT_ONLINE_TIMEOUT_MS)
      this.updateEntry(name, { provider: providerName, binding, phase: "connected" })
      this.logger(`${name}: online`)
      return { name, provider: providerName, phase: "connected", binding }
    })
  }

  async suspend(name: string): Promise<void> {
    checkMachineName(name)
    return this.serial(name, async () => {
      const { providerName, provider, entry } = this.resolve(name)
      if (!entry) throw new MachinesError("not-found", `${name} does not exist`)
      this.logger(`${name}: suspending`)
      const binding = await this.steps(provider.suspend, this.vars(name, provider, entry.binding))
      this.updateEntry(name, { provider: providerName, binding, phase: "suspended" })
    })
  }

  async destroy(name: string): Promise<void> {
    checkMachineName(name)
    return this.serial(name, async () => {
      const { provider, entry } = this.resolve(name)
      this.logger(`${name}: destroying`)
      // With no binding the create may have been cut short: the provider's destroy looks the resource up by name.
      await this.steps(provider.destroy, this.vars(name, provider, entry?.binding ?? {}))
      // Already forgotten is the state this call wants.
      await this.api("DELETE", `/api/experimental/machine/${encodeURIComponent(name)}`, undefined, [404])
      this.updateEntry(name, undefined)
    })
  }

  async list(): Promise<EnvironmentRow[]> {
    const machines = new Map((await this.machines()).map((machine) => [machine.id, machine.status.type]))
    return Object.entries(this.readState().environments).map(([name, entry]) => ({
      name,
      provider: entry.provider,
      phase: entry.phase,
      machine: machines.get(name) ?? "absent",
      binding: entry.binding,
    }))
  }
}

export const createManager = (options: ManagerOptions): Manager => new MachineManager(options)