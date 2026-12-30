// The lifecycle of remote execution environments, in the four steps of OpenCode's `WorkspaceProvider`:
//
//   create    get or make the resource (a VM, a container, a sandbox) and hand it a join string
//   connect   make its worker run and reach the server, then wait until the server sees it online
//   suspend   stop paying for it while keeping what `connect` needs to bring it back
//   destroy   release it and forget the machine on the server
//
// What each step does is configuration: commands and HTTP requests (see actions.ts). The state file keeps, for each
// environment, its binding as it is after every step that captured something, and the operation a process is running
// on it. Every change to the state is made under a lock file. When the state cannot be written after a step ran, the
// binding goes to a recovery file, so a machine that is still billed is never forgotten.

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { acquireLock } from "../../core/grants-io"
import { DEFAULT_STEP_TIMEOUT_MS, runCommand, runSteps, type Action, type Binding, type ExecRunner, type Steps, type Vars } from "./actions"
import { MachinesError } from "./errors"
import type { WorkerConfig } from "./worker-source"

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

export interface ServerSettings {
  /** The OpenCode server's HTTP address, as this manager reaches it. */
  readonly url?: string
  readonly username?: string
  /** The server password: a literal, `{ "env": "NAME" }`, `{ "file": "path" }`, or `{ "cred": "NAME" }` (a stored credential). */
  readonly password?: string | { readonly env: string } | { readonly file: string } | { readonly cred: string }
  /** The WebSocket address a worker dials, when it differs from `url` (a tunnel, a public hostname). Wins over the default. */
  readonly linkUrl?: string
}

export interface MachinesConfig {
  /** Which worker file a machine receives (machines/manager/worker-source.ts). Unset: the bundled one. */
  readonly worker?: WorkerConfig
  /** Optional: `createManager` supplies the server when the configuration does not name one. */
  readonly server?: ServerSettings
  readonly providers: Readonly<Record<string, Provider>>
  readonly environments?: Readonly<
    Record<string, { readonly provider: string; readonly vars?: Readonly<Record<string, unknown>> }>
  >
}

/**
 * `creating`: the create steps have not all finished (a failed create, or one still running). `created`: the machine
 * exists and is not connected yet. `connected`: online. `suspended`: stopped, and `up` brings it back.
 */
export type Phase = "creating" | "created" | "connected" | "suspended"

/** The operation a process runs on an environment. It is removed when the operation ends, also when it fails. */
export interface Operation {
  readonly op: "up" | "suspend" | "destroy"
  readonly pid: number
  readonly host: string
  readonly startedAt: number
}

export interface Entry {
  readonly provider: string
  readonly binding: Binding
  readonly phase: Phase
  readonly op?: Operation
}

interface State {
  readonly version: 1
  readonly environments: Record<string, Entry>
}

interface Recovery {
  readonly version: 1
  readonly name: string
  readonly savedAt: number
  readonly entry: Entry
}

export interface MachineInfo {
  readonly id: string
  readonly status: {
    readonly type: "unpaired" | "offline" | "online" | "incompatible"
    /** The worker's version. Meaningful only while `type` is "online"; not a secret. */
    readonly version?: string
  }
}

/** What the panel and the CLI may show: no binding values, no join strings, no password. */
export interface MachineSnapshot {
  readonly name: string
  readonly provider: string
  readonly phase: Phase | "unrecorded" | "configured"
  /** Whether the server reports the machine online. Undefined when the server could not be asked. */
  readonly online?: boolean
  /** The keys of the binding, never their values. */
  readonly bindingKeys: string[]
  /** The worker's version as the server reports it, when it does. */
  readonly workerVersion?: string
}

export interface EnvironmentRow {
  readonly name: string
  readonly provider: string
  /** `unrecorded`: the binding is in a recovery file, because the state could not be written. */
  /** `unrecorded`: only a recovery file knows it. `configured`: in the machines file and never created, so nothing exists or costs yet. */
  readonly phase: Phase | "unrecorded" | "configured"
  /** What the server says of the machine: `absent` when the server does not know it. */
  readonly machine: string
  /**
   * What the provider's steps captured. A binding may hold what a provider's API returned, so callers must not show
   * these values to a model: show `bindingKeys` instead.
   */
  readonly binding: Binding
  /** The keys of `binding`. They name the captured values and are safe to show. */
  readonly bindingKeys: string[]
}

export interface UpResult {
  readonly name: string
  readonly provider: string
  readonly phase: "connected"
  /** See `EnvironmentRow.binding`: the values may be secret; callers must not show them to a model. */
  readonly binding: Binding
}

export interface ManagerOptions {
  readonly config: MachinesConfig
  /** The directory relative paths in the configuration start from: the OpenCode config folder. `{{root}}` in a template is this. */
  readonly root: string
  /** The absolute path of the built worker. `{{workerPath}}` in a template is this, so a provider can copy it to a host. */
  readonly workerPath: string
  /** The server to use where the configuration file does not set one: the address and password apex already has. */
  readonly server?: ServerSettings
  /** Where `state.json` lives. Required: the caller picks it (apex: its own state folder, never the config folder). Mode 0700. */
  readonly stateDir: string
  /** The environment variables steps and the server password are read from. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly fetch?: typeof fetch
  readonly exec?: ExecRunner
  readonly clock?: () => number
  /** Applied to every text that leaves the library in an error, after the secret values are removed. */
  readonly redact?: (text: string) => string
  /** Resolves `{{cred.NAME}}` and `{ "cred": "NAME" }` to a stored secret. Undefined: not there or locked. Never opens a dialog. */
  readonly credential?: (name: string) => string | undefined
  /** Progress lines. Silent by default: the library writes nothing to the console. */
  readonly logger?: (message: string) => void
  /** Runs `run` while holding the lock of `file`, and throws when it cannot be held. Default: a lock file next to it. */
  readonly lock?: <T>(file: string, run: () => T) => T
  /** The process an operation records as its own. Default: this process. */
  readonly pid?: number
  /** The machine an operation records as its own. Default: this host's name. */
  readonly host?: string
}

export interface Manager {
  /** Every environment this manager knows, with what the server says of its machine, and the recovery files. Values included: not for a model. */
  list(): Promise<EnvironmentRow[]>
  /** The read-only view for a panel or the CLI: no binding values, no join strings. `online` is undefined when the server cannot be asked. */
  snapshot(): Promise<MachineSnapshot[]>
  /** Creates (or, with `replace`, replaces) the invite of `name` on the server: the join string a worker takes to join. */
  invite(name: string, replace: boolean): Promise<string>
  /** Brings `name` up: creates it on first use (or again, when its create did not finish), connects it, and waits until the server sees it online. */
  up(name: string, options?: { readonly provider?: string; readonly rejoin?: boolean }): Promise<UpResult>
  suspend(name: string): Promise<void>
  /** Releases the machine. When a step fails, the entry stays with its binding, so the call can be repeated. */
  destroy(name: string): Promise<void>
  /**
   * Asks the worker of `name` to update itself (OpenCode's update route). Throws a MachinesError: `invalid-version` (400),
   * `refused` (409: the worker refuses), `offline` (503: offline or no answer), `not-found` (404), `server` (other).
   */
  updateWorker(name: string, options?: WorkerUpdateOptions): Promise<WorkerUpdate>
  /** True while this state file has an operation running in this process (the `running` set). Optional: fakes may omit it. */
  busy?(): boolean
  /** The names in the state file: the machines that exist (not configured only). Reads the file now. Optional: fakes may omit it. */
  recorded?(): string[]
}

export interface WorkerUpdateOptions {
  /** `major.minor.patch`. Unset: the version the server recommends. */
  readonly version?: string
  /** `drain` (the server's default) waits for running commands; `force` stops them. */
  readonly mode?: "drain" | "force"
}

/** The worker's first answer. `up-to-date`: it already runs that version, nothing is done. */
export interface WorkerUpdate {
  readonly machine: string
  readonly version: string
  readonly state: "downloading" | "draining" | "restarting" | "up-to-date"
  readonly runningProcesses?: number
  readonly activeForwards?: number
}

const MACHINE_NAME = /^[a-z][a-z0-9-]{1,62}$/
const LINK_PATH = "/api/experimental/machine/link"
const LOCK_WAIT_MS = 15_000
const WRITE_ATTEMPTS = 3
const DEFAULT_ONLINE_TIMEOUT_MS = 120_000
const API_TIMEOUT_MS = 30_000
const POLL_MS = 500

/** Operations this process is running, by state file and name. */
const running = new Set<string>()

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const isLockFailure = (cause: unknown) => cause instanceof MachinesError && cause.code === "state-locked"

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    return isRecord(cause) && cause.code === "EPERM"
  }
}

const withoutOp = (entry: Entry): Entry => {
  const { op: _operation, ...rest } = entry
  return rest
}

const stepLimit = (steps: Steps | undefined) => {
  const list: ReadonlyArray<Action> = steps === undefined ? [] : Array.isArray(steps) ? steps : [steps as Action]
  return list.reduce(
    (sum, action) => sum + (("exec" in action ? action.timeoutMs : action.http.timeoutMs) ?? DEFAULT_STEP_TIMEOUT_MS),
    0,
  )
}

export const checkMachineName = (name: string) => {
  if (!MACHINE_NAME.test(name) || name === "local")
    throw new MachinesError(
      "invalid-name",
      `${JSON.stringify(name)} is not a machine name: lowercase letters, digits and hyphens, starting with a letter, 2 to 63 characters, and not "local"`,
    )
}

/** The `machines` block of apex's configuration, checked for the shape the library reads (the schema checks the rest). */
export const machinesConfigOf = (value: unknown): MachinesConfig => {
  if (!isRecord(value)) throw new MachinesError("config", "the machines configuration must be an object")
  if (value.server !== undefined && !isRecord(value.server)) throw new MachinesError("config", `"machines.server" must be an object`)
  if (!isRecord(value.providers)) throw new MachinesError("config", `"machines.providers" is required`)
  return value as unknown as MachinesConfig
}

const defaultLock = <T>(file: string, run: () => T): T => {
  const release = acquireLock(file, LOCK_WAIT_MS)
  if (!release) throw new MachinesError("state-locked", "the machine state is locked by another process")
  try {
    return run()
  } finally {
    release()
  }
}

/** What an operation's steps read and write while it runs. */
interface Run {
  readonly current: () => Entry
  readonly steps: (steps: Steps | undefined, vars: Vars & { readonly binding: Binding }) => Promise<Binding>
  readonly save: (patch: { readonly binding?: Binding; readonly phase?: Phase }) => void
  /** Ends the operation: `undefined` removes the entry. */
  readonly finish: (record: Entry | undefined) => void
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
  private readonly pid: number
  private readonly host: string
  private readonly server: ServerSettings
  private readonly url: string
  /** The operations on each name run one after the other in this process. */
  private readonly queues = new Map<string, Promise<void>>()

  constructor(private readonly options: ManagerOptions) {
    this.server = { ...options.server, ...options.config.server }
    if (!this.server.url)
      throw new MachinesError(
        "config",
        "no OpenCode server address: set server.url in the configuration file, or pass server.url to createManager",
      )
    this.url = this.server.url
    this.stateDir = options.stateDir
    this.env = options.env ?? process.env
    this.fetchImpl = options.fetch ?? fetch
    this.exec = options.exec ?? runCommand
    this.clock = options.clock ?? Date.now
    this.redact = options.redact ?? ((text) => text)
    this.logger = options.logger ?? (() => {})
    this.lock = options.lock ?? defaultLock
    this.pid = options.pid ?? process.pid
    this.host = options.host ?? os.hostname()
  }

  // -- state ----------------------------------------------------------------------------------------------------------

  private stateFile() {
    return path.join(this.stateDir, "state.json")
  }

  private key(name: string) {
    return `${this.stateFile()}\u0000${name}`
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

  private writeState(state: State) {
    const file = this.stateFile()
    // A binding may hold whatever a provider's API returned, so the file is as private as a credential.
    const temporary = `${file}.${randomUUID()}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
    fs.renameSync(temporary, file)
  }

  /** Runs a locked write, again when the lock is busy: up to WRITE_ATTEMPTS times. */
  private attempt<T>(run: () => T): T {
    let last: unknown
    for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
      try {
        return run()
      } catch (cause) {
        if (!isLockFailure(cause)) throw cause
        last = cause
      }
    }
    throw last
  }

  /**
   * Records `record` as the entry of `name` (`undefined` removes it). When the lock stays busy after a step ran, the
   * record goes to a recovery file and the error says where.
   */
  private writeRecord(name: string, record: Entry | undefined, stepRan: boolean) {
    this.ensureStateDir()
    try {
      this.attempt(() =>
        this.lock(this.stateFile(), () => {
          const state = this.readState()
          const environments = { ...state.environments }
          if (record) environments[name] = record
          else delete environments[name]
          this.writeState({ version: 1, environments })
        }),
      )
    } catch (cause) {
      if (!isLockFailure(cause) || !stepRan || !record) throw cause
      const file = this.writeRecovery(name, record)
      throw new MachinesError(
        "state-locked",
        `the machine state stayed locked, so the binding of ${name} is saved in ${file}; \`destroy ${name}\` releases the machine from it`,
      )
    }
  }

  private writeRecovery(name: string, record: Entry): string {
    const savedAt = this.clock()
    let file = path.join(this.stateDir, `recovery-${name}-${savedAt}.json`)
    for (let n = 1; fs.existsSync(file); n++) file = path.join(this.stateDir, `recovery-${name}-${savedAt}-${n}.json`)
    const body: Recovery = { version: 1, name, savedAt, entry: withoutOp(record) }
    fs.writeFileSync(file, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 })
    return file
  }

  private recoveries(): Array<Recovery & { readonly file: string }> {
    let files: string[]
    try {
      files = fs.readdirSync(this.stateDir)
    } catch {
      return []
    }
    const found: Array<Recovery & { readonly file: string }> = []
    for (const file of files) {
      if (!/^recovery-.+\.json$/.test(file)) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.stateDir, file), "utf8")) as Recovery
        if (isRecord(parsed) && typeof parsed.name === "string" && isRecord(parsed.entry))
          found.push({ ...parsed, file: path.join(this.stateDir, file) })
      } catch {
        // Not a recovery file of this library: left alone.
      }
    }
    return found.sort((a, b) => a.savedAt - b.savedAt)
  }

  private latestRecovery(name: string): Entry | undefined {
    return this.recoveries().filter((recovery) => recovery.name === name).at(-1)?.entry
  }

  private removeRecoveries(name: string) {
    for (const recovery of this.recoveries()) if (recovery.name === name) fs.rmSync(recovery.file, { force: true })
  }

  // -- operations -----------------------------------------------------------------------------------------------------

  /** The time an operation may run before another process may take it over: the sum of its step limits. */
  private limitOf(providerName: string, kind: Operation["op"]): number {
    const provider = this.options.config.providers[providerName]
    if (!provider) return DEFAULT_STEP_TIMEOUT_MS
    if (kind === "up")
      return (
        stepLimit(provider.create) +
        stepLimit(provider.connect) +
        (provider.onlineTimeoutMs ?? DEFAULT_ONLINE_TIMEOUT_MS) +
        API_TIMEOUT_MS
      )
    return stepLimit(kind === "suspend" ? provider.suspend : provider.destroy)
  }

  /** An operation is stale when its process is gone, it runs on another host, or it outlived its limits. */
  private stale(name: string, entry: Entry): boolean {
    const operation = entry.op
    if (!operation) return false
    // Another host's operation cannot be checked from here: it holds the name until its time limit has passed.
    if (operation.host === this.host) {
      if (!alive(operation.pid)) return true
      // This process's own operation that is not running here was left behind by a run that never finished.
      if (operation.pid === this.pid && !running.has(this.key(name))) return true
    }
    return this.clock() - operation.startedAt > this.limitOf(entry.provider, operation.op)
  }

  /**
   * Claims `name` for an operation, under the lock: fails with `busy` when another live operation holds it. The
   * record it starts from is the state entry, or else a recovery record, whichever holds more of the binding.
   */
  private begin(name: string, kind: Operation["op"], providerName: string, mustExist: boolean) {
    const operation: Operation = { op: kind, pid: this.pid, host: this.host, startedAt: this.clock() }
    const outcome: { record?: Entry; adopted: boolean } = { adopted: false }
    this.ensureStateDir()
    this.attempt(() =>
      this.lock(this.stateFile(), () => {
        const state = this.readState()
        const existing = state.environments[name]
        // Read under the lock: a destroy that finished a moment ago leaves nothing to adopt, and nothing is written for it.
        const recovered = this.latestRecovery(name)
        if (existing === undefined && recovered === undefined && mustExist) throw new MachinesError("not-found", `${name} does not exist`)
        if (existing?.op && !this.stale(name, existing))
          throw new MachinesError(
            "busy",
            `${name} is busy: ${existing.op.op} by pid ${existing.op.pid} on ${existing.op.host} since ${new Date(existing.op.startedAt).toISOString()}`,
          )
        if (existing?.op) this.logger(`${name}: taking over the ${existing.op.op} of pid ${existing.op.pid} on ${existing.op.host}, which is not running`)
        const adopt = recovered !== undefined && (existing === undefined || Object.keys(recovered.binding).length > Object.keys(existing.binding).length)
        const from = adopt ? recovered : (existing ?? recovered)
        outcome.adopted = adopt
        outcome.record = { provider: providerName, binding: from?.binding ?? {}, phase: from?.phase ?? "creating", op: operation }
        this.writeState({ version: 1, environments: { ...state.environments, [name]: outcome.record } })
      }),
    )
    if (outcome.adopted) this.removeRecoveries(name)
    running.add(this.key(name))
    return { current: withoutOp(outcome.record!), operation }
  }

  /** Runs `body` as the operation `kind` on `name`: the entry is saved before the first step and after each capture. */
  private async operate<T>(
    name: string,
    kind: Operation["op"],
    providerName: string,
    mustExist: boolean,
    body: (run: Run) => Promise<T>,
  ): Promise<T> {
    const claim = this.begin(name, kind, providerName, mustExist)
    const operation = claim.operation
    let current = claim.current
    let stepRan = false
    let finished = false
    const write = (record: Entry | undefined, ran: boolean) => this.writeRecord(name, record, ran)
    const run: Run = {
      current: () => current,
      steps: (steps, vars) =>
        runSteps(steps, vars, {
          fetch: this.fetchImpl,
          exec: this.exec,
          redact: (text) => this.safe(text),
          onStep: () => {
            stepRan = true
          },
          onBinding: (binding) => {
            current = { ...current, binding }
            write({ ...current, op: operation }, true)
          },
        }),
      save: (patch) => {
        current = { ...current, ...patch }
        write({ ...current, op: operation }, true)
      },
      finish: (record) => {
        write(record, stepRan)
        finished = true
      },
    }
    try {
      return await body(run)
    } finally {
      if (!finished) {
        try {
          write(withoutOp(current), stepRan)
        } catch (cause) {
          this.logger(`${name}: the operation ended and could not be recorded: ${cause instanceof Error ? cause.message : String(cause)}`)
        }
      }
      running.delete(this.key(name))
    }
  }

  private resolve(name: string, requested: string | undefined, known: Entry | undefined) {
    const providerName = known?.provider ?? requested ?? this.options.config.environments?.[name]?.provider
    if (!providerName)
      throw new MachinesError(
        "no-provider",
        `no provider for ${name}: pass a provider name, or list it under "environments" in the configuration`,
      )
    if (known && requested !== undefined && requested !== known.provider)
      throw new MachinesError(
        "provider-mismatch",
        `${name} already exists on provider ${known.provider}; destroy it before moving it to ${requested}`,
      )
    const provider = this.options.config.providers[providerName]
    if (!provider) throw new MachinesError("unknown-provider", `provider ${providerName} is not in the configuration`)
    return { providerName, provider }
  }

  private vars(name: string, provider: Provider, binding: Binding, join?: string): Vars & { readonly binding: Binding } {
    return {
      name,
      root: this.options.root,
      workerPath: this.options.workerPath,
      serverUrl: this.url,
      linkUrl: this.linkUrl(),
      env: this.env,
      vars: { ...provider.vars, ...this.options.config.environments?.[name]?.vars },
      cred: this.options.credential,
      binding,
      ...(join === undefined ? {} : { join }),
    }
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

  // -- the OpenCode server --------------------------------------------------------------------------------------------

  private password(): string | undefined {
    const password = this.server.password
    if (password === undefined || typeof password === "string") return password
    if ("cred" in password) {
      const value = this.options.credential?.(password.cred)
      if (!value) throw new MachinesError("password", `the server password is the stored credential ${password.cred}, which is not available: unlock the credential store`)
      return value
    }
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

  /** One HTTP call to the OpenCode server, with the password as Basic auth. A network failure is a `server` error. */
  private async call(method: string, route: string, body?: unknown): Promise<{ readonly status: number; readonly ok: boolean; readonly text: string }> {
    const password = this.password()
    const url = new URL(route, this.url)
    let response: Response
    try {
      // The password goes to this address only: a redirect is not followed (it would send the password on).
      response = await this.fetchImpl(url, {
        method,
        redirect: "manual",
        headers: {
          ...(password === undefined
            ? {}
            : {
                authorization: `Basic ${Buffer.from(`${this.server.username ?? "opencode"}:${password}`).toString("base64")}`,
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
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      const location = response.headers.get("location")
      await response.body?.cancel().catch(() => undefined)
      let target = ""
      try {
        if (location) target = ` to ${this.safe(new URL(location, url).href)}`
      } catch {
        target = ` to ${this.safe(location ?? "")}`
      }
      throw new MachinesError(
        "server",
        `the OpenCode server answered with a redirect${target}; set machines.server.url to the final address. The password was not sent to the redirect target.`,
      )
    }
    return { status: response.status, ok: response.ok, text: await response.text() }
  }

  /** The `message` of an error body, or the body itself. Redacted by the caller's `safe`. */
  private detailOf(text: string): string {
    try {
      const parsed: unknown = JSON.parse(text)
      return isRecord(parsed) && typeof parsed.message === "string" ? parsed.message : text
    } catch {
      return text
    }
  }

  private async api<A>(method: string, route: string, body?: unknown, allow: ReadonlyArray<number> = []): Promise<A> {
    const { status, ok, text } = await this.call(method, route, body)
    if (allow.includes(status)) return undefined as A
    if (!ok) {
      const detail = this.detailOf(text)
      if (status === 403)
        throw new MachinesError(
          "server",
          `the OpenCode server refused: ${this.safe(detail)}. Machines are experimental: start it with OPENCODE_FLAGS=machines.`,
        )
      throw new MachinesError("server", `the OpenCode server answered ${status} to ${method} ${route}: ${this.safe(detail)}`)
    }
    return (text ? JSON.parse(text) : undefined) as A
  }

  private machines = async () => (await this.api<{ data: ReadonlyArray<MachineInfo> }>("GET", "/api/experimental/machine")).data

  /** The address a worker dials: `linkUrl`, or the server's own URL as a WebSocket one. */
  linkUrl() {
    if (this.server.linkUrl) return this.server.linkUrl
    const link = new URL(LINK_PATH, this.url)
    link.protocol = link.protocol === "https:" ? "wss:" : "ws:"
    return link.href
  }

  async invite(name: string, replace: boolean): Promise<string> {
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

  async up(name: string, options: { readonly provider?: string; readonly rejoin?: boolean } = {}): Promise<UpResult> {
    checkMachineName(name)
    return this.serial(name, async () => {
      const entry = this.readState().environments[name]
      const recovered = this.latestRecovery(name)
      const { providerName, provider } = this.resolve(name, options.provider, entry ?? recovered)
      return this.operate(name, "up", providerName, false, async (run) => {
        const known = entry ?? recovered
        let join: string | undefined
        if (run.current().phase === "creating") {
          // A create that did not finish is run again: the steps adopt what the first one made.
          join = await this.invite(name, known !== undefined)
          this.logger(`${name}: creating on ${providerName}`)
          run.save({ binding: await run.steps(provider.create, this.vars(name, provider, run.current().binding, join)) })
          run.save({ phase: "created" })
        } else if (options.rejoin) {
          join = await this.invite(name, true)
        }
        this.logger(`${name}: connecting`)
        run.save({ binding: await run.steps(provider.connect, this.vars(name, provider, run.current().binding, join)) })
        await this.waitOnline(name, provider.onlineTimeoutMs ?? DEFAULT_ONLINE_TIMEOUT_MS)
        run.finish({ ...run.current(), phase: "connected" })
        this.logger(`${name}: online`)
        return { name, provider: providerName, phase: "connected", binding: run.current().binding }
      })
    })
  }

  async suspend(name: string): Promise<void> {
    checkMachineName(name)
    return this.serial(name, async () => {
      const entry = this.readState().environments[name]
      if (!entry) throw new MachinesError("not-found", `${name} does not exist`)
      const { providerName, provider } = this.resolve(name, undefined, entry)
      await this.operate(name, "suspend", providerName, true, async (run) => {
        this.logger(`${name}: suspending`)
        const binding = await run.steps(provider.suspend, this.vars(name, provider, run.current().binding))
        run.finish({ provider: providerName, binding, phase: "suspended" })
      })
    })
  }

  async destroy(name: string): Promise<void> {
    checkMachineName(name)
    return this.serial(name, async () => {
      const known = this.readState().environments[name] ?? this.latestRecovery(name)
      // Neither an entry nor a recovery record: nothing to release, and nothing is written.
      if (known === undefined) throw new MachinesError("not-found", `${name} does not exist`)
      const { providerName, provider } = this.resolve(name, undefined, known)
      await this.operate(name, "destroy", providerName, true, async (run) => {
        this.logger(`${name}: destroying`)
        // A create that was cut short may have left a binding: the provider's destroy uses it, or looks the resource up by name.
        await run.steps(provider.destroy, this.vars(name, provider, run.current().binding))
        // The provider's steps succeeded: only now is the machine forgotten on the server.
        await this.api("DELETE", `/api/experimental/machine/${encodeURIComponent(name)}`, undefined, [404])
        run.finish(undefined)
        this.removeRecoveries(name)
      })
    })
  }

  async updateWorker(name: string, options: WorkerUpdateOptions = {}): Promise<WorkerUpdate> {
    checkMachineName(name)
    const body = { ...(options.version === undefined ? {} : { version: options.version }), ...(options.mode === undefined ? {} : { mode: options.mode }) }
    const { status, ok, text } = await this.call("POST", `/api/experimental/machine/${encodeURIComponent(name)}/update`, body)
    if (ok) return (JSON.parse(text) as { data: WorkerUpdate }).data
    const detail = this.safe(this.detailOf(text))
    if (status === 400) throw new MachinesError("invalid-version", `the server refused the version: ${detail}`)
    if (status === 409) throw new MachinesError("refused", `${name} refused the update: ${detail}`)
    if (status === 503) throw new MachinesError("offline", `${name} is offline or did not answer the update: ${detail}`)
    if (status === 404) throw new MachinesError("not-found", `${name} is not known to the server`)
    if (status === 403) throw new MachinesError("server", `the OpenCode server refused: ${detail}. Machines are experimental: start it with OPENCODE_FLAGS=machines.`)
    throw new MachinesError("server", `the OpenCode server answered ${status} to the update of ${name}: ${detail}`)
  }

  busy(): boolean {
    const prefix = `${this.stateFile()}\u0000`
    return [...running].some((key) => key.startsWith(prefix))
  }

  recorded(): string[] {
    return Object.keys(this.readState().environments)
  }

  async list(): Promise<EnvironmentRow[]> {
    this.ensureStateDir()
    return this.rows(new Map((await this.machines()).map((machine) => [machine.id, machine.status.type])))
  }

  async snapshot(): Promise<MachineSnapshot[]> {
    this.ensureStateDir()
    let machines: Map<string, string> | undefined
    let versions = new Map<string, string>()
    try {
      const list = await this.machines()
      machines = new Map(list.map((machine) => [machine.id, machine.status.type]))
      // The version is in the online status only (OpenCode's Machine.Info): an offline machine has none.
      versions = new Map(
        list.flatMap((machine) =>
          machine.status.type === "online" && typeof machine.status.version === "string" ? [[machine.id, machine.status.version] as const] : [],
        ),
      )
    } catch {
      // The server cannot be asked: the state alone is shown, with online unknown.
    }
    return this.rows(machines ?? new Map()).map((row) => {
      const workerVersion = versions.get(row.name)
      return {
        name: row.name,
        provider: row.provider,
        phase: row.phase,
        ...(machines === undefined ? {} : { online: row.machine === "online" }),
        ...(workerVersion === undefined ? {} : { workerVersion }),
        bindingKeys: row.bindingKeys,
      }
    })
  }

  /** The rows of the state, the recovery files and the configured environments. `machines` maps a machine name to the server's word for it. */
  private rows(machines: ReadonlyMap<string, string>): EnvironmentRow[] {
    const rows: EnvironmentRow[] = Object.entries(this.readState().environments).map(([name, entry]) => ({
      name,
      provider: entry.provider,
      phase: entry.phase,
      machine: machines.get(name) ?? "absent",
      binding: entry.binding,
      bindingKeys: Object.keys(entry.binding),
    }))
    for (const recovery of this.recoveries())
      rows.push({
        name: recovery.name,
        provider: recovery.entry.provider,
        phase: "unrecorded",
        machine: machines.get(recovery.name) ?? "absent",
        binding: recovery.entry.binding,
        bindingKeys: Object.keys(recovery.entry.binding),
      })
    // What the file offers and nobody has started: without its name nobody could ask for it.
    for (const [name, environment] of Object.entries(this.options.config.environments ?? {}))
      if (!rows.some((row) => row.name === name))
        rows.push({ name, provider: environment.provider, phase: "configured", machine: machines.get(name) ?? "absent", binding: {}, bindingKeys: [] })
    return rows
  }
}

export const createManager = (options: ManagerOptions): Manager => new MachineManager(options)