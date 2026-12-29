/**
 * Machines (experimental, docs/MACHINES.md): four tools that start, suspend and destroy the remote environments the person
 * configured in the machines file, plus one prompt line per agent that tells it how to search a machine. The library is
 * machines/ (unofficial; OpenCode's own machine tools copy and search them).
 *
 * `modules.machines` is off by default. With it on but OpenCode's `machines` flag off, no tool is registered and the person
 * gets one notice. Destroying asks the person first (`machines.confirmDestroy`, default on).
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { SystemPart } from "@opencode/ai/effect"
import { existsSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { checkMachineName, createManager, loadMachinesConfig, MachinesError, type Manager, type ServerSettings } from "./machines/manager/index.js"
import { ADVISOR_PROMPT_LINE, machineFailure, machinePromptLines, machineRow, machinesStateDir, SEARCH_PROMPT_LINE } from "./core/machines-core.js"
import { resolveRootSessionID } from "./core/advisor-session.js"
import { EN, ES } from "./core/text/machines-text.js"
import { personSay } from "./core/speaking.js"
import { speaking } from "./core/language.js"
import { pluginLog } from "./core/plugin-log.js"
import type { CredUiPort } from "./core/cred-tools.js"
import { readServerPassword, resolveServerEndpoint } from "./core/server-endpoint.js"
import type { HostFlagState } from "./core/host-flag.js"
import { personNotice, localizeNotice } from "./endpoints.js"
import { loadPackagedSkills } from "./core/skills.js"
import { ADVISOR_AGENT_ID } from "./core/advisor-agent.js"
import { LIBRARIAN_AGENT_ID } from "./core/learn-librarian.js"
import { RUNNER_AGENT_ID } from "./core/tools-run.js"
import { BUTLER_AGENT_ID } from "./core/voice/butler.js"

const say = personSay(EN, ES)

export const TOOL_OUTPUT_SCHEMA = { type: "object", additionalProperties: true } as const

/** The built worker the library copies to a machine (the `{{workerPath}}` of a template). */
export const MACHINE_WORKER = fileURLToPath(new URL("./dist/apex-machine-worker.mjs", import.meta.url))

/** The English notice when the flag is off: the person gets it once, in their language (endpoints.ts localizeNotice). */
export const FLAG_OFF_NOTICE = EN.flagOff
localizeNotice(FLAG_OFF_NOTICE, (ctx, sessionID) => speaking(ctx, sessionID, () => say("flagOff")))

export interface MachinesOptions {
  /** Absolute path of the machines file (machines.configFile, or <OpenCode config folder>/apex-machines.json). */
  readonly configFile: string
  /** machines.confirmDestroy: ask the person before a destroy. */
  readonly confirmDestroy: boolean
  /** The effective value of OpenCode's `machines` flag (core/host-flag.ts createHostFlag). Anything but "on": off. */
  readonly flag: () => Promise<HostFlagState>
  /** Absolute path of the built worker (dist/apex-machine-worker.mjs in this package). */
  readonly workerPath: string
  /** The person's decision. Without it a destroy is not done. */
  readonly ui?: Pick<CredUiPort, "askApproval">
  /** Text for the person in the session's language. Default: English. */
  readonly speak?: <T>(sessionID: string | undefined, body: () => T) => T
  /** Redacts every text that leaves the module (tool answers, errors). */
  readonly redact?: (text: string) => string
  /** The server the library uses where the file names none (address and password apex already has). */
  readonly server?: () => ServerSettings | undefined
  /** Delays before asking the flag again while it is unknown. Default: FLAG_RETRY_MS. */
  readonly retryMs?: readonly number[]
  /** Where the library keeps its state. Default: apex's state folder (machinesStateDir), never the config folder. */
  readonly stateDir?: string
  /** Builds the manager. Tests replace it; the default is the library. */
  readonly manager?: (file: string, workerPath: string, redact: (text: string) => string, server: ServerSettings | undefined, stateDir: string) => Manager
  /** The directory the approval asks about. */
  readonly directory?: string
}

/** The server address and password apex already has (core/server-endpoint.ts). The password is a literal here, never logged. */
export function serverSettings(directory: string): ServerSettings | undefined {
  const endpoint = resolveServerEndpoint({ directory })
  if (!endpoint.baseUrl) return undefined
  const password = readServerPassword(endpoint.auth.password)
  return { url: endpoint.baseUrl, username: endpoint.auth.username, ...(password ? { password } : {}) }
}

const defaultManager = (file: string, workerPath: string, redact: (text: string) => string, server: ServerSettings | undefined, stateDir: string): Manager =>
  createManager({
    config: loadMachinesConfig(file),
    root: dirname(file),
    workerPath,
    server,
    stateDir,
    redact,
    logger: (message) => pluginLog("info", `[apex] machines: ${redact(message)}`),
  })

/** Environments the file names. Read again only when the file's mtime changes; 0 when it is missing or unreadable. */
export function environmentCounter(file: string): () => number {
  let stamp: number | undefined
  let count = 0
  return () => {
    let mtime: number
    try {
      mtime = statSync(file).mtimeMs
    } catch {
      stamp = undefined
      return 0
    }
    if (mtime !== stamp) {
      stamp = mtime
      try {
        count = Object.keys(loadMachinesConfig(file).environments ?? {}).length
      } catch {
        count = 0
      }
    }
    return count
  }
}

/** The line for one agent: the advisor gets its own; the helpers apex runs in the background get none. */
export function machineLineFor(agent: string): string | undefined {
  if (agent === ADVISOR_AGENT_ID) return ADVISOR_PROMPT_LINE
  if (agent === LIBRARIAN_AGENT_ID || agent === RUNNER_AGENT_ID || agent === BUTLER_AGENT_ID) return undefined
  return SEARCH_PROMPT_LINE
}

type Args = Record<string, unknown>
type ToolContext = { sessionID?: string; signal?: AbortSignal }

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

/**
 * Registers what the module needs, without delaying the plugin's load:
 *  - the skill and the `context` hook, at once (the hook acts only while the flag is known to be on);
 *  - the flag is asked in a background fiber, again while it answers "unknown" (FLAG_RETRY_MS). "on": the four tools are
 *    added and OpenCode reloads its tools, so they exist without a restart. "off": the person gets the notice, once. "unknown"
 *    for the whole budget: nothing shown, one log line.
 */
export function register(ctx: Plugin.Context, options: MachinesOptions): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // The skill exists whenever the module is on (core/skills.ts keeps it out of the rest); its tools need the flag too.
    const skill = loadPackagedSkills().find((entry) => entry.id === "apex-machines")
    if (skill) yield* ctx.skill.transform((editor) => void editor.add(skill as never))
    const redact = options.redact ?? ((text: string) => text)
    const speak = options.speak ?? ((_sessionID, body) => body())
    const directory = options.directory ?? ctx.location.directory
    const build = options.manager ?? defaultManager
    let manager: Manager | undefined
    const getManager = (): Manager => {
      if (!existsSync(options.configFile)) {
        throw new MachinesError("config", `no machines file at ${options.configFile}; copy machines/example.json from the apex package there and edit it`)
      }
      manager ??= build(options.configFile, options.workerPath, redact, options.server?.(), options.stateDir ?? machinesStateDir())
      return manager
    }

    const run = async (body: () => Promise<unknown>) => {
      try {
        return (await body()) as Record<string, unknown>
      } catch (error) {
        return machineFailure(error, redact)
      }
    }

    const rows = async () => (await getManager().list()).map((row) => machineRow(row, redact))

    const tool = (definition: {
      name: string
      description: string
      properties: Record<string, unknown>
      required?: string[]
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
            Effect.promise(async () => ({ output: await run(() => definition.run((raw ?? {}) as Args, toolCtx ?? {})) })),
        } as never)
      })

    const nameArg = (args: Args) => {
      const name = String(args.name ?? "")
      checkMachineName(name)
      return name
    }

    // The flag as far as it is known. Only "on" lets the hook act.
    let flag: HostFlagState | undefined

    // The prompt line: pushed at the end of the system parts, like <env-secrets>. Evaluated on every call: the file is
    // read again when its mtime changes, so a first environment added later shows up without a restart.
    const environments = environmentCounter(options.configFile)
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
        properties: { name: { type: "string" }, rejoin: { type: "boolean", description: "Ask for a new join string (it expires after 5 minutes)" } },
        required: ["name"],
        run: async (args, toolCtx) => {
          const name = nameArg(args)
          const started = getManager().up(name, { rejoin: args.rejoin === true })
          const result = await untilAborted(started, toolCtx.signal)
          return { ok: true, name: redact(result.name), provider: redact(result.provider), phase: result.phase }
        },
      })

      yield* tool({
        name: "apex_machine_suspend",
        description: "Suspend a remote machine you are done with. Its disk is kept.",
        properties: { name: { type: "string" } },
        required: ["name"],
        run: async (args) => {
          const name = nameArg(args)
          await getManager().suspend(name)
          return { ok: true, name, phase: "suspended" }
        },
      })

      yield* tool({
        name: "apex_machine_destroy",
        description: "Destroy a remote machine and its disk. Only when the person asked for it; the person is asked to confirm.",
        properties: { name: { type: "string" } },
        required: ["name"],
        run: async (args, toolCtx) => {
          const name = nameArg(args)
          const row = (await getManager().list()).find((item) => item.name === name)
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
          await getManager().destroy(name)
          return { ok: true, name, action: "destroyed" }
        },
      })

      if (typeof ctx.tool.reload === "function") yield* ctx.tool.reload()
    })

    // Asks the flag in the background, without holding the plugin's load: "unknown" is asked again, a definite answer ends it.
    const watch = Effect.gen(function* () {
      for (const wait of options.retryMs ?? FLAG_RETRY_MS) {
        if (wait > 0) yield* Effect.sleep(wait)
        flag = yield* Effect.promise(() => options.flag().catch((): HostFlagState => "unknown"))
        if (flag === "on") {
          yield* enable
          return
        }
        if (flag === "off") {
          const notify = yield* personNotice(ctx)
          notify(FLAG_OFF_NOTICE)
          return
        }
      }
      pluginLog("warn", "[apex] machines: OpenCode's machines flag stayed unknown; the tools are not added until OpenCode restarts")
    })
    yield* Effect.forkScoped(watch)
  })
}
