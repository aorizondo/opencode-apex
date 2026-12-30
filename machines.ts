/**
 * Machines (experimental, docs/MACHINES.md): four tools that start, suspend and destroy the remote environments the person
 * configured in the machines file, plus one prompt line per agent that tells it how to search a machine. The library is
 * machines/ (unofficial; OpenCode's own machine tools copy and search them).
 *
 * `modules.machines` is on by default (2.5.1). When OpenCode's `machines` flag is off, apex writes that one key itself, once, at
 * idle, under the rules of docs/HOST-FLAGS.md, and then registers the tools without a restart. Where apex may not write it (the
 * person or the environment decided), no tool is registered and the person gets one notice. Destroying asks the person first (`machines.confirmDestroy`, default on).
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { SystemPart } from "@opencode/ai/effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { checkMachineName, createManager, machinesConfigOf, MachinesError, resolveWorkerSource, type CredentialResolver, type Manager, type MachinesConfig, type ServerSettings, type WorkerSource } from "./machines/manager/index.js"
import { ADVISOR_PROMPT_LINE, legacyMachinesFileNotice, machineFailure, machineRow, machinesStateDir, SEARCH_PROMPT_LINE } from "./core/machines-core.js"
import { resolveRootSessionID } from "./core/advisor-session.js"
import { storedSecret, type MachineAllowance } from "./core/env-inject.js"
import { EN, ES } from "./core/text/machines-text.js"
import { personSay } from "./core/speaking.js"
import { speaking } from "./core/language.js"
import { pluginLog } from "./core/plugin-log.js"
import type { CredUiPort } from "./core/cred-tools.js"
import { readServerPassword, resolveServerEndpoint } from "./core/server-endpoint.js"
import type { HostFlagState, MachinesFlagOutcome } from "./core/host-flag.js"
import { personNotice, localizeNotice } from "./endpoints.js"
import { loadPackagedSkills } from "./core/skills.js"
import { ADVISOR_AGENT_ID } from "./core/advisor-agent.js"
import { LIBRARIAN_AGENT_ID } from "./core/learn-librarian.js"
import { RUNNER_AGENT_ID } from "./core/tools-run.js"
import { BUTLER_AGENT_ID } from "./core/voice/butler.js"
import { machinesDesk, type MachineAction, type MachineRunOptions, type MachinesPort } from "./core/machines-rpc.js"
import type { MachinesDoorAction, MachinesDoorOutput, MachinesUpdateAllOutput } from "./rpc-ui.js"
import { DoorClientError, doorStatus, ensureDoor, rotateDoorToken, startDoor, stopDoor, type DoorClientOptions, type DoorInputs, type DoorSettings, type DoorView } from "./core/machines-door-client.js"
import { readFileSync } from "node:fs"

const say = personSay(EN, ES)

export const TOOL_OUTPUT_SCHEMA = { type: "object", additionalProperties: true } as const

/** The built worker the library copies to a machine (the `{{workerPath}}` of a template). */
export const MACHINE_WORKER = fileURLToPath(new URL("./dist/apex-machine-worker.mjs", import.meta.url))

/** The English notice when the flag is off: the person gets it once, in their language (endpoints.ts localizeNotice). */
export const FLAG_OFF_NOTICE = EN.flagOff
localizeNotice(FLAG_OFF_NOTICE, (ctx, sessionID) => speaking(ctx, sessionID, () => say("flagOff")))

export interface MachinesOptions {
  /** The `machines` block of apex's configuration (global or personal only). Checked by machinesConfigOf. */
  readonly config: unknown
  /** apex's version: the door's daemon is replaced when the plugin is newer (core/daemon-client.ts). Without it the door refuses to run. */
  readonly version?: string
  /** The door (core/machines-door-client.ts). Default: the daemon client. Tests replace it. */
  readonly door?: DoorPort
  /** Names that receive secrets (cred.env.machines): the door never gives them a join string. */
  readonly secretNames?: readonly string[]
  /** cred.env.machines (global config only): machine name -> the variables it may receive, or "*". Shown by machines.list `receives`. */
  readonly receives?: () => Readonly<Record<string, MachineAllowance>>
  /** The OpenCode config folder: `{{root}}` and a relative `machines.worker.path` start here. */
  readonly configDir: string
  /** machines.confirmDestroy: ask the person before a destroy. */
  readonly confirmDestroy: boolean
  /** The effective value of OpenCode's `machines` flag (core/host-flag.ts createHostFlag). Anything but "on": off. `fresh` asks again, past the cache. */
  readonly flag: (fresh?: boolean) => Promise<HostFlagState>
  /** The config file holds experimental.machines: true (core/host-flag.ts machinesFlagBridge). Asked before a refusal is shown. */
  readonly flagInFile?: () => Promise<boolean>
  /** Pause between fresh reads once apex's write is settled "written" (the host's view follows the file a few seconds later). Default 1000. */
  readonly flagPollMs?: number
  /** Settles once apex's attempt ends: "written" (the flag is asked again) or "refused" (the notice). */
  readonly flagSettled?: () => Promise<MachinesFlagOutcome>
  /** True the first time for this key (remembered in apex's state file). Default: true. */
  readonly remember?: (key: string) => Promise<boolean>
  /** The built worker the configuration falls back to (dist/apex-machine-worker.mjs in this package). */
  readonly bundledWorker?: string
  /** Resolves `{{cred.NAME}}` and a `{ "cred": NAME }` password. Default: core/env-inject.ts storedSecret (unlocked store only, no dialog). */
  readonly credential?: CredentialResolver
  /** The person's decision. Without it a destroy is not done. */
  readonly ui?: Pick<CredUiPort, "askApproval">
  /** Text for the person in the session's language. Default: English. */
  readonly speak?: <T>(sessionID: string | undefined, body: () => T) => T
  /** Redacts every text that leaves the module (tool answers, errors). */
  readonly redact?: (text: string) => string
  /** The server the library uses where the configuration names none (address and password apex already has). */
  readonly server?: () => ServerSettings | undefined
  /** Delays before asking the flag again while it is unknown. Default: FLAG_RETRY_MS. */
  readonly retryMs?: readonly number[]
  /** Where the library keeps its state. Default: apex's state folder (machinesStateDir), never the config folder. */
  readonly stateDir?: string
  /** Builds the manager. Tests replace it; the default is the library. */
  readonly manager?: (input: ManagerInput) => Manager
  /** The directory the approval asks about. */
  readonly directory?: string
}

/** The door's calls, as the module makes them (core/machines-door-client.ts). */
export interface DoorPort {
  status(): Promise<DoorView>
  ensure(inputs: DoorInputs): Promise<DoorView | null>
  start(inputs: DoorInputs): Promise<DoorView>
  stop(): Promise<DoorView>
  rotate(): Promise<DoorView>
}

const noVersion = (): never => {
  throw new Error("the door needs apex's version: the machines module was registered without one")
}

const daemonDoor = (version: string | undefined, directory: string): DoorPort => {
  if (version === undefined) return { status: noVersion, ensure: noVersion, start: noVersion, stop: noVersion, rotate: noVersion }
  const options: DoorClientOptions = { version, directory }
  return {
    status: () => doorStatus(options),
    ensure: (inputs) => ensureDoor(inputs, options),
    start: (inputs) => startDoor(inputs, options),
    stop: () => stopDoor(options),
    rotate: () => rotateDoorToken(options),
  }
}

/** `machines.door` as the configuration holds it (apex fills in the defaults; this only reads the shape). */
export function doorSettingsOf(config: unknown): DoorSettings {
  const door = (typeof config === "object" && config !== null && (config as { door?: unknown }).door) || {}
  const value = door as Record<string, unknown>
  return {
    enabled: value.enabled === true,
    ...(typeof value.host === "string" ? { host: value.host } : {}),
    ...(typeof value.port === "number" ? { port: value.port } : {}),
    ...(typeof value.publicUrl === "string" ? { publicUrl: value.publicUrl } : {}),
    open: value.open === true,
    fixed: value.fixed === "any" || value.fixed === "off" ? value.fixed : "names",
    fixedNames: Array.isArray(value.fixedNames) ? value.fixedNames.map(String) : [],
    tokenInQuery: value.tokenInQuery !== false,
  }
}

/** The server address and password apex already has (core/server-endpoint.ts). The password is a literal here, never logged. */
export function serverSettings(directory: string): ServerSettings | undefined {
  const endpoint = resolveServerEndpoint({ directory })
  if (!endpoint.baseUrl) return undefined
  const password = readServerPassword(endpoint.auth.password)
  return { url: endpoint.baseUrl, username: endpoint.auth.username, ...(password ? { password } : {}) }
}

/** What the manager is built from: the checked block, the worker file and the server. */
export interface ManagerInput {
  readonly config: MachinesConfig
  readonly root: string
  readonly workerPath: string
  readonly server: ServerSettings | undefined
  readonly stateDir: string
  readonly redact: (text: string) => string
  readonly credential?: CredentialResolver
}

const defaultManager = (input: ManagerInput): Manager =>
  createManager({
    config: input.config,
    root: input.root,
    workerPath: input.workerPath,
    server: input.server,
    stateDir: input.stateDir,
    redact: input.redact,
    credential: input.credential,
    logger: (message) => pluginLog("info", `[apex] machines: ${input.redact(message)}`),
  })

/**
 * The door's inputs from the configuration and the server. The server password: the literal or file/env of
 * `machines.server.password`, else the one apex has. A stored credential is not read here (the door gets none).
 */
export function doorInputsOf(options: Pick<MachinesOptions, "config" | "configDir" | "stateDir" | "bundledWorker" | "server" | "secretNames">): DoorInputs | undefined {
  const server = options.server?.()
  const url = server?.url ?? (typeof (options.config as { server?: { url?: unknown } })?.server?.url === "string" ? String((options.config as { server: { url: string } }).server.url) : undefined)
  if (!url) return undefined
  const configured = (options.config as { server?: { password?: unknown } })?.server?.password
  let password: string | undefined = typeof server?.password === "string" ? server.password : undefined
  if (typeof configured === "string") password = configured
  else if (typeof configured === "object" && configured !== null && "env" in configured) password = process.env[String((configured as { env: unknown }).env)]
  else if (typeof configured === "object" && configured !== null && "file" in configured) {
    try {
      password = readFileSync(join(options.configDir, String((configured as { file: unknown }).file)), "utf8").trim()
    } catch {
      password = undefined
    }
  }
  const environments = Object.keys(machinesConfigOf(options.config).environments ?? {})
  return {
    settings: doorSettingsOf(options.config),
    machines: options.config,
    configDir: options.configDir,
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    bundledWorker: options.bundledWorker ?? MACHINE_WORKER,
    server: { url, ...(server?.username === undefined ? {} : { username: server.username }), ...(password === undefined ? {} : { password }) },
    protectedNames: [...new Set([...(options.secretNames ?? []), ...environments])],
  }
}

export interface MachinesRuntime {
  readonly manager: Manager
  readonly worker: WorkerSource
}

/**
 * The manager and the worker file it hands out, built from the configuration. Reused by the door and the CLI lanes; each
 * call builds a new one. Throws a MachinesError (`config`, `worker`) when the configuration or the worker is unusable.
 */
export async function openMachines(options: MachinesOptions): Promise<MachinesRuntime> {
  const config = machinesConfigOf(options.config)
  const redact = options.redact ?? ((text: string) => text)
  const bundled = options.bundledWorker ?? MACHINE_WORKER
  const stateDir = options.stateDir ?? machinesStateDir()
  const worker = await resolveWorkerSource(config.worker, { bundled, root: options.configDir, stateDir })
  const server = options.server?.()
  const build = options.manager ?? defaultManager
  const credential = options.credential ?? storedSecret
  const manager = build({ config, root: options.configDir, workerPath: worker.path, server, stateDir, redact, credential })
  return { manager, worker }
}

/**
 * Notice about the retired machines file: once per process, and only while the file is still in the config folder.
 * Returns true when it logged the notice.
 */
let legacyNoticed = false
export function noticeLegacyMachinesFile(
  configDir: string,
  exists: (file: string) => boolean = existsSync,
  log: (message: string) => void = (message) => pluginLog("warn", message),
): boolean {
  if (legacyNoticed) return false
  const file = join(configDir, "apex-machines.json")
  if (!exists(file)) return false
  legacyNoticed = true
  log(legacyMachinesFileNotice(file))
  return true
}

/** The environments the configuration names: the prompt line shows the agents only when there is one. */
export function environmentCounter(config: unknown): () => number {
  let count = 0
  try {
    count = Object.keys(machinesConfigOf(config).environments ?? {}).length
  } catch {
    count = 0
  }
  return () => count
}

/** The providers the configuration names (machines.list `providers`). Empty when the block does not read. */
export function providerNamesOf(config: unknown): string[] {
  try {
    return Object.keys(machinesConfigOf(config).providers ?? {})
  } catch {
    return []
  }
}

/** The variables a machine receives per cred.env.machines: its names, or ["*"] for every variable. Empty when it has none. */
export function receivesOf(allowed: Readonly<Record<string, MachineAllowance>>, name: string): string[] {
  if (!Object.hasOwn(allowed, name)) return []
  const value = allowed[name]
  return value === "*" ? ["*"] : [...(value ?? [])]
}

/** The origin (scheme, host, port) of a public address: no path, query or userinfo. Undefined when it is not an address. */
export function originOf(address: string | undefined): string | undefined {
  if (address === undefined) return undefined
  try {
    const origin = new URL(address).origin
    return origin === "null" ? undefined : origin
  } catch {
    return undefined
  }
}

/** The line for one agent: the advisor gets its own; the helpers apex runs in the background get none. */
export function machineLineFor(agent: string): string | undefined {
  if (agent === ADVISOR_AGENT_ID) return ADVISOR_PROMPT_LINE
  if (agent === LIBRARIAN_AGENT_ID || agent === RUNNER_AGENT_ID || agent === BUTLER_AGENT_ID) return undefined
  return SEARCH_PROMPT_LINE
}

type Args = Record<string, unknown>
type ToolContext = { sessionID?: string; agent?: string; signal?: AbortSignal }

/** Stops waiting for `work` when `signal` aborts. The work itself is not cancelled: the library keeps its recorded state. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new AbortedWait())
    if (signal.aborted) return stop()
    signal.addEventListener("abort", stop, { once: true })
    work.then(
      (value) => (signal.removeEventListener("abort", stop), resolve(value)),
      (error) => (signal.removeEventListener("abort", stop), reject(error)),
    )
  })
}
class AbortedWait extends Error {
  readonly code = "aborted"
  constructor() {
    super("stopped waiting: the call was aborted. The machine may still be starting; call apex_machine_list to see its phase.")
    this.name = "AbortedWait"
  }
}

/** Retry delays while OpenCode's flag answers "unknown" (its server may not listen yet): about a minute in all. */
export const FLAG_RETRY_MS: readonly number[] = [0, 1000, 2000, 4000, 8000, 16000, 32000]
/** Fresh reads after apex's write is settled "written": 120 polls, about two minutes (the host measured about 5 s). */
const WRITTEN_POLLS = 120

/**
 * Registers what the module needs, without delaying the plugin's load:
 *  - the skill and the `context` hook, at once (the hook acts only while the flag is known to be on);
 *  - the flag is asked in a background fiber, again while it answers "unknown" (FLAG_RETRY_MS). "on": the tools are added and
 *    OpenCode reloads its tools, so they exist without a restart. Otherwise the fiber waits, with no timer, for apex's write to
 *    settle: "refused" gives the notice, once; "written" reads the flag fresh until it shows "on".
 */
export function register(ctx: Plugin.Context, options: MachinesOptions): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // The skill exists whenever the module is on (core/skills.ts keeps it out of the rest); its tools need the flag too.
    const skill = loadPackagedSkills().find((entry) => entry.id === "apex-machines")
    if (skill)
      yield* ctx.skill.transform((editor) => {
        // Not over a skill of the same id: the person's own (or OpenCode's) wins, see core/skills.ts.
        if (!editor.get(skill.id)) editor.add(skill as never)
      })
    const redact = options.redact ?? ((text: string) => text)
    const speak = options.speak ?? ((_sessionID, body) => body())
    const directory = options.directory ?? ctx.location.directory
    noticeLegacyMachinesFile(options.configDir)
    // Built on first use, and built again after a failure (a worker that was not there yet, a locked store).
    let manager: Promise<Manager> | undefined
    // Every operation the manager runs is tracked by the desk whoever starts it (the panel or an agent tool): busy while it
    // runs, its outcome in lastOutcome. An operation the desk already tracks (the panel's) passes through untracked.
    const ACTION_OF: Record<string, MachineAction> = { up: "up", suspend: "suspend", destroy: "destroy", updateWorker: "update" }
    const tracked = (raw: Manager): Manager =>
      new Proxy(raw, {
        get(target, prop) {
          const action = typeof prop === "string" && Object.hasOwn(ACTION_OF, prop) ? ACTION_OF[prop] : undefined
          const value = Reflect.get(target, prop, target)
          if (action === undefined || typeof value !== "function") return value
          return (name: string, ...rest: unknown[]) => {
            const work = () => (value as (...args: unknown[]) => Promise<unknown>).call(target, name, ...rest)
            return desk.busyOf(name) !== undefined ? work() : desk.track(redact, name, action, work)
          }
        },
      })
    // The built manager, once it exists: the panel's busy and recorded answers read it (sync).
    let built: Manager | undefined
    const getManager = (): Promise<Manager> => {
      manager ??= openMachines({ ...options, redact }).then(
        (runtime) => (built = runtime.manager, tracked(runtime.manager)),
        (error: unknown) => {
          manager = undefined
          throw error
        },
      )
      return manager
    }

    const run = async (body: () => Promise<unknown>) => {
      try {
        return (await body()) as Record<string, unknown>
      } catch (error) {
        return machineFailure(error, redact)
      }
    }

    const rows = async () => (await (await getManager()).list()).map((row) => machineRow(row, redact))
    const door = options.door ?? daemonDoor(options.version, ctx.location?.directory ?? process.cwd())
    const doorSettings = doorSettingsOf(options.config)
    const doorRow = (view: DoorView) => ({
      state: view.state,
      port: view.port,
      publicUrl: redact(view.publicUrl ?? view.route ?? ""),
      restarts: view.restarts,
      lastError: view.lastError === null ? null : redact(view.lastError),
      open: doorSettings.open,
      fixed: doorSettings.fixed,
    })

    const tool = (definition: {
      name: string
      description: string
      properties: Record<string, unknown>
      required?: string[]
      /** The tool changes a machine: the windows that show the panel are told (core/machines-rpc.ts). */
      changes?: boolean
      run: (args: Args, toolCtx: ToolContext) => Promise<unknown>
    }) =>
      ctx.tool.transform((editor) => {
        editor.add({
          name: definition.name,
          description: definition.description,
          input: {
            type: "object",
            properties: definition.properties,
            ...(definition.required ? { required: definition.required } : {}),
            additionalProperties: false,
          },
          output: TOOL_OUTPUT_SCHEMA,
          execute: (raw: unknown, toolCtx: ToolContext) =>
            Effect.promise(async () => {
              const output = await run(() => definition.run((raw ?? {}) as Args, toolCtx ?? {}))
              if (definition.changes === true) desk.changed()
              return { output }
            }),
        } as never)
      })

    const nameArg = (args: Args) => {
      const name = String(args.name ?? "")
      checkMachineName(name)
      return name
    }

    // The flag as far as it is known. Only "on" lets the hook act.
    let flag: HostFlagState | undefined

    /** One update of `name`, as the desk tracks it: busy until the worker answers, its outcome in the row. */
    const updateOne = (name: string, update: { readonly version?: string; readonly mode: "drain" | "force" }) =>
      desk
        .track(redact, name, "update", async () => (await getManager()).updateWorker(name, { ...(update.version === undefined ? {} : { version: update.version }), mode: update.mode }))
        .then((answer) => ({ ok: true, name, version: answer.version, state: answer.state, ...(answer.state === "up-to-date" ? { message: `${name} already runs version ${answer.version}: nothing to do.` } : {}) }))

    /** One update per name, in turn: the agent tool's all: true and the panel's updateAll share this loop. */
    const updateEach = async (names: readonly string[], update: { readonly version?: string; readonly mode: "drain" | "force" }) => {
      const results: Record<string, unknown>[] = []
      for (const name of names) {
        try {
          results.push(await updateOne(name, update))
        } catch (error) {
          results.push({ ...(await machineFailure(error, redact)), name })
        }
      }
      return results
    }

    /** machines.door for the panel: status, start or stop. The address is reduced to its origin; no token, no join string. */
    const doorPanel = async (action: MachinesDoorAction): Promise<MachinesDoorOutput> => {
      const settings = doorSettings
      const answer = (view: DoorView): MachinesDoorOutput => {
        const origin = originOf(view.publicUrl ?? view.route ?? undefined)
        return {
          ok: true,
          enabled: settings.enabled,
          state: view.state,
          ...(view.port === null ? {} : { port: view.port }),
          ...(origin === undefined ? {} : { publicUrl: redact(origin) }),
          restarts: view.restarts,
          ...(view.lastError === null ? {} : { lastError: redact(view.lastError).slice(0, 400) }),
          open: settings.open,
          fixed: settings.fixed,
        }
      }
      // A read with the door off never reaches the daemon: no file read, no call.
      if (action === "status" && !settings.enabled) return { ok: false, enabled: false, state: "stopped", code: "door-off" }
      if (action === "status") return answer(await door.status())
      if (action === "stop") return answer(await door.stop())
      if (!settings.enabled) return { ok: false, enabled: false, state: "stopped", code: "door-off" }
      const inputs = doorInputsOf({ config: options.config, configDir: options.configDir, stateDir: options.stateDir, bundledWorker: options.bundledWorker, server: options.server, secretNames: options.secretNames })
      if (!inputs) return { ok: false, enabled: true, state: "stopped", code: "no-server" }
      return answer(await door.start(inputs))
    }

    // The panel's access (core/machines-rpc.ts): listed and acted on only while the flag is known to be on. Detached when
    // the plugin closes, so a reload never leaves a port of the old instance behind.
    const desk = machinesDesk(directory)
    const port: MachinesPort = {
      ready: () => flag === "on",
      snapshot: async () => {
        const allowed = options.receives?.() ?? {}
        const rows = await (await getManager()).snapshot()
        return rows.map((row) => ({ ...row, receives: receivesOf(allowed, row.name) }))
      },
      run: async (action, name, runOptions = {}) => {
        const current = await getManager()
        const provider = runOptions.provider
        if (action === "up") return current.up(name, { ...(provider === undefined ? {} : { provider }), ...(runOptions.rejoin === true ? { rejoin: true } : {}) })
        if (action === "suspend") return current.suspend(name)
        if (action === "update") return current.updateWorker(name, { ...(runOptions.version === undefined ? {} : { version: runOptions.version }), mode: runOptions.force === true ? "force" : "drain" })
        return current.destroy(name)
      },
      confirmDestroy: options.confirmDestroy,
      redact,
      providers: () => providerNamesOf(options.config),
      // The desk marks every operation from its start (queued ones included); the manager's own set covers what it started itself.
      busy: () => desk.anyBusy() || (built?.busy?.() ?? false),
      recorded: () => built?.recorded?.() ?? [],
      door: async (action) => {
        try {
          return await doorPanel(action)
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error)
          return { ok: false, enabled: doorSettings.enabled, state: "failed", code: error instanceof DoorClientError && error.code === "locked" ? "locked" : "daemon", error: redact(raw).slice(0, 400) }
        }
      },
      updateMany: async (input): Promise<MachinesUpdateAllOutput> => {
        try {
          const all = await (await getManager()).list()
          const online = all.filter((row) => row.machine === "online")
          if (online.length === 0) return { ok: false, code: "none-online" }
          const skipped: { name: string; code: string }[] = all.filter((row) => row.machine !== "online" && row.phase !== "configured").map((row) => ({ name: row.name, code: "offline" }))
          const free: string[] = []
          for (const row of online) {
            if (desk.busyOf(row.name) === undefined) free.push(row.name)
            else skipped.push({ name: row.name, code: "busy" })
          }
          const results = await updateEach(free, { ...(input.version === undefined ? {} : { version: input.version }), mode: input.force === true ? "force" : "drain" })
          const started: string[] = []
          for (const item of results) {
            if (item.ok === true) started.push(String(item.name))
            else skipped.push({ name: String(item.name), code: String(item.code) })
          }
          return { ok: results.every((item) => item.ok === true), started, skipped }
        } catch (error) {
          const raw = error instanceof Error ? error.message : String(error)
          return { ok: false, code: "unavailable", error: redact(raw).slice(0, 400) }
        }
      },
    }
    const detach = desk.attach(port)
    yield* Effect.addFinalizer(() => Effect.sync(detach))

    // The prompt line: pushed at the end of the system parts, like <env-secrets>. Evaluated on every call: the file is
    // read again when its mtime changes, so a first environment added later shows up without a restart.
    const environments = environmentCounter(options.config)
    if (typeof ctx.session?.hook === "function") {
      yield* ctx.session.hook("context", (event) =>
        Effect.sync(() => {
          if (flag !== "on" || environments() < 1) return
          const line = machineLineFor(String(event.agent))
          if (line) event.system.push(SystemPart.make(line))
        }),
      )
    }

    // The four tools, added once the flag is on. OpenCode reloads its tools so they appear in this session.
    const enable = Effect.gen(function* () {
      yield* tool({
        name: "apex_machine_list",
        description: "List the remote machines configured for this server: name, provider, phase (configured: never started; creating, created, connected, suspended, unrecorded) and the state the server reports. No secrets.",
        properties: {},
        run: async () => ({ ok: true, machines: await rows() }),
      })

      yield* tool({
        name: "apex_machine_up",
        description: "Start a configured remote machine (creates it the first time) and wait until it is online. May cost money and can take minutes.",
        properties: {
          name: { type: "string" },
          provider: { type: "string", description: "Provider for this start only (the one the machine was created with is kept)" },
          rejoin: { type: "boolean", description: "Ask for a new join string (it expires after 5 minutes)" },
        },
        required: ["name"],
        changes: true,
        run: async (args, toolCtx) => {
          const name = nameArg(args)
          const provider = typeof args.provider === "string" && args.provider !== "" ? args.provider : undefined
          const started = (await getManager()).up(name, { rejoin: args.rejoin === true, ...(provider === undefined ? {} : { provider }) })
          const result = await untilAborted(started, toolCtx.signal)
          return { ok: true, name: redact(result.name), provider: redact(result.provider), phase: result.phase }
        },
      })

      yield* tool({
        name: "apex_machine_suspend",
        description: "Suspend a remote machine you are done with. Its disk is kept.",
        properties: { name: { type: "string" } },
        required: ["name"],
        changes: true,
        run: async (args) => {
          const name = nameArg(args)
          await (await getManager()).suspend(name)
          return { ok: true, name, phase: "suspended" }
        },
      })

      yield* tool({
        name: "apex_machine_destroy",
        description: "Destroy a remote machine and its disk. Only when the person asked for it; the person is asked to confirm.",
        properties: { name: { type: "string" } },
        required: ["name"],
        changes: true,
        run: async (args, toolCtx) => {
          const name = nameArg(args)
          const row = (await (await getManager()).list()).find((item) => item.name === name)
          if (!row || row.phase === "configured") return { ok: false, code: "not-found", message: `no machine named ${name} exists` }
          if (options.confirmDestroy) {
            // The question goes to the root session: a subagent's session is not shown in any window, so it would time out.
            const own = toolCtx.sessionID ?? ""
            if (own === "" || !options.ui) return { ok: false, code: "no-ui", message: redact(speak(own, () => say("noUi"))) }
            const sessionID = await resolveRootSessionID(ctx, own).catch(() => own)
            const answer = await options.ui.askApproval({
              sessionID,
              directory,
              title: redact(speak(sessionID, () => say("destroyTitle", { name }))),
              description: redact(speak(sessionID, () => say("destroyHelp", { name, provider: row.provider }))),
              options: [
                { id: "keep", label: speak(sessionID, () => say("keep")) },
                { id: "destroy", label: speak(sessionID, () => say("destroy")) },
              ],
              timeoutMs: 120_000,
            })
            if (answer.status !== "answered" || answer.option !== "destroy") {
              return { ok: false, code: "not-confirmed", message: redact(speak(sessionID, () => say("notDestroyed", { name }))) }
            }
          }
          await (await getManager()).destroy(name)
          return { ok: true, name, action: "destroyed" }
        },
      })

      yield* tool({
        name: "apex_machine_update",
        description: "Update a machine's worker to a version (default: the one OpenCode recommends), or every online machine with all: true. Answers the state (downloading, draining, restarting, up-to-date). Build only.",
        properties: {
          name: { type: "string" },
          all: { type: "boolean", description: "Every online machine instead of one name" },
          version: { type: "string", description: "major.minor.patch" },
          force: { type: "boolean", description: "Stop running commands and port forwards instead of waiting for them" },
        },
        changes: true,
        run: async (args, toolCtx) => {
          const version = typeof args.version === "string" && args.version !== "" ? args.version : undefined
          const mode = args.force === true ? "force" : "drain"
          if (args.all === true) {
            if (args.name !== undefined) return { ok: false, code: "usage", message: "give a machine name or all: true, not both" }
            const online = (await rows()).filter((row) => row.state === "online")
            const results = await updateEach(online.map((row) => row.name), { ...(version === undefined ? {} : { version }), mode })
            return { ok: results.every((item) => item.ok === true), updated: results.length, results, ...(online.length === 0 ? { message: "no online machine to update" } : {}) }
          }
          if (args.name === undefined || args.name === "") return { ok: false, code: "usage", message: "give a machine name or all: true" }
          return updateOne(nameArg(args), { ...(version === undefined ? {} : { version }), mode })
        },
      })

      yield* tool({
        name: "apex_machine_door",
        description: "The provisioning door: it gives the worker and a join string to machines that cannot reach this computer. action: status (any agent), or start, stop, rotate (build only). start and rotate need machines.door.enabled in the person's config. Never answers the token: the person reads it with apex_cred_show (apex-machines-door).",
        properties: { action: { type: "string", enum: ["status", "start", "stop", "rotate"] } },
        required: ["action"],
        run: async (args, toolCtx) => {
          const action = String(args.action ?? "")
          if (!["status", "start", "stop", "rotate"].includes(action)) return { ok: false, code: "usage", message: "action must be status, start, stop or rotate" }
          if (action === "status") return { ok: true, ...doorRow(await door.status()) }
          if (toolCtx.agent !== "build") return { ok: false, code: "not-allowed", message: "only the build agent starts, stops or rotates the door" }
          if (action === "stop") return { ok: true, ...doorRow(await door.stop()) }
          if (!doorSettings.enabled) return { ok: false, code: "door-off", message: redact(speak(toolCtx.sessionID, () => say("doorOff"))) }
          const inputs = doorInputsOf({ config: options.config, configDir: options.configDir, stateDir: options.stateDir, bundledWorker: options.bundledWorker, server: options.server, secretNames: options.secretNames })
          if (!inputs) return { ok: false, code: "no-server", message: "the door needs the OpenCode server address: set machines.server.url" }
          const view = action === "start" ? await door.start(inputs) : await door.rotate()
          return { ok: true, action, ...doorRow(view) }
        },
      })

      if (typeof ctx.tool.reload === "function") yield* ctx.tool.reload()

      // The door starts with the plugin when the person turned it on. Never blocks the load: one log line on failure.
      if (doorSettings.enabled) {
        yield* Effect.promise(async () => {
          try {
            const inputs = doorInputsOf({ config: options.config, configDir: options.configDir, stateDir: options.stateDir, bundledWorker: options.bundledWorker, server: options.server, secretNames: options.secretNames })
            if (!inputs) return pluginLog("warn", "[apex] machines: the door did not start: no OpenCode server address (set machines.server.url)")
            await door.ensure(inputs)
          } catch (error) {
            pluginLog("warn", `[apex] machines: the door did not start: ${redact(error instanceof Error ? error.message : String(error))}`)
          }
        })
      }
    })

    // Asks the flag in the background, without holding the plugin's load. "unknown" is asked again (FLAG_RETRY_MS). "on": the tools are
    // added. Otherwise the watch waits for apex's attempt to end, with NO timer: the idle hook settles it (host-flags.ts), "written" or
    // "refused" (not final for an unreadable config, so no settle then). "refused": the notice, once. "written": the host shows the key a
    // few seconds after the file, so the flag is read fresh until it shows "on" (bounded: WRITTEN_POLLS).
    const notifyOnce = Effect.gen(function* () {
      const first = options.remember ? yield* Effect.promise(() => options.remember!("machines-off").catch(() => true)) : true
      if (first) {
        const notify = yield* personNotice(ctx)
        notify(FLAG_OFF_NOTICE)
      }
    })
    const watch = Effect.gen(function* () {
      const delays = options.retryMs ?? FLAG_RETRY_MS
      const pollMs = options.flagPollMs ?? 1000
      const read = (fresh: boolean) => Effect.promise(() => options.flag(fresh).catch((): HostFlagState => "unknown"))
      let last: HostFlagState = "unknown"
      for (const wait of delays) {
        if (wait > 0) yield* Effect.sleep(wait)
        last = yield* read(false)
        flag = last
        if (last === "on") {
          yield* enable
          return
        }
        if (last === "off") break
      }
      if (!options.flagSettled) {
        if (last === "off") yield* notifyOnce
        return
      }
      const outcome = yield* Effect.promise(() => options.flagSettled!())
      if (outcome === "refused") {
        // Rule: no refusal may tell the person the flag is off before the flag was checked again, on the server and in the file.
        // The server's view lags a few seconds, so a read here can still miss a write that just happened.
        last = yield* read(true)
        flag = last
        const inFile = options.flagInFile ? yield* Effect.promise(() => options.flagInFile!().catch(() => false)) : false
        if (last !== "on" && !inFile) {
          yield* notifyOnce
          return
        }
        if (last === "on") {
          yield* enable
          return
        }
      }
      for (let poll = 0; poll < WRITTEN_POLLS; poll++) {
        yield* Effect.sleep(pollMs)
        last = yield* read(true)
        flag = last
        if (last === "on") {
          yield* enable
          return
        }
      }
      pluginLog("warn", "[apex] machines: the flag was written, but OpenCode's config still does not show it after two minutes; the tools are added after a restart")
    })
    yield* Effect.forkScoped(watch)
  })
}
