/**
 * Host flags module (2.4.42, docs/HOST-FLAGS.md): `/apex-flags` and the automatic proposal or write of OpenCode's `experimental.*` flags.
 * The policy is core/host-flags-table.ts, the planning and writing core/host-flags.ts. With `hostFlags.mode` "off" (default) this module
 * registers only the command, which answers that the mode is off, and reads and writes no other flag. The one exception (2.5.1): the
 * `machines` flag, written at idle when the machines module is on and every condition of machinesGate holds (docs/HOST-FLAGS.md).
 */

import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin/effect"
import { commandArgument } from "./core/command-args.js"
import { stateDirectory } from "./core/server-endpoint.js"
import { sayHidden } from "./core/hidden-messages.js"
import { pluginLog } from "./core/plugin-log.js"
import { createHostFlags, machinesGate, proposalHash, type ApplyResult, type FlagLine, type HostFlagsMode, type HostFlagsService, type Modules, type View } from "./core/host-flags.js"
import { createHostFlagReader, installMachinesFlagBridge, machinesFlagDone, settleMachinesFlag, type FlagReading } from "./core/host-flag.js"
import { openCodeGlobalDir } from "./core/config.js"
import { personSay, phrase, sayN, spoken } from "./core/speaking.js"
import { EN, ES, PHRASES_ES } from "./core/text/flags-text.js"
import { commandText, speaking } from "./core/language.js"

const say = personSay(EN, ES)

/** The subset of the loaded config the module reads. */
export interface HostFlagsConfigInput {
  readonly modules?: Record<string, boolean | undefined>
  readonly idleCompact?: unknown
  readonly advisor?: { learn?: { enabled?: boolean } }
  readonly redact?: { mode?: string }
  readonly cred?: { kdbx?: { enabled?: boolean }; env?: { inject?: boolean } }
}

/** Which apex modules really run (the ones that make an OpenCode flag redundant). A module disabled by a load failure counts as off. */
export function hostFlagModules(config: HostFlagsConfigInput, idleCompactDefault: boolean, failed: ReadonlySet<string> = new Set()): Modules {
  const on = (key: string, fallback: boolean, feature: string) => (config.modules?.[key] ?? fallback) && !failed.has(feature)
  return {
    // The config only: a load failure of the machines module does not turn the flag's owner off (its key stays as it is).
    machines: config.modules?.machines ?? true,
    plan: on("plan", true, "plan"),
    compaction: on("idleCompact", idleCompactDefault, "idle compact"),
    memory: on("advisor", true, "advisor") && (config.advisor?.learn?.enabled ?? true) && !failed.has("memory tools"),
    credInject:
      on("cred", true, "cred") && on("redact", true, "redact") && (config.redact?.mode ?? "strict") === "strict" && (config.cred?.kdbx?.enabled ?? false) && (config.cred?.env?.inject ?? false),
    swarm: on("swarm", true, "swarm"),
  }
}

const plain = (text: unknown, max = 160) => String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, max)
const MACHINES_ONLY: readonly string[] = ["machines"]
const word = (value: boolean | undefined) => say(value === undefined ? "unset" : value ? "on" : "off")
const isPending = (line: FlagLine): boolean => line.status === "will-set" || line.status === "will-update" || line.status === "will-remove"

/** The text of `/apex-flags` (view). Pure. */
export function renderView(view: View, mode: HostFlagsMode): string {
  if (view.problem && view.lines.length === 0) return say("problem", { problem: plain(phrase(PHRASES_ES, view.problem), 300) })
  const out = [say("head", { mode, file: plain(view.file, 200) })]
  if (view.problem) out.push(say("note", { problem: plain(phrase(PHRASES_ES, view.problem), 300) }))
  out.push(say("columns"))
  for (const line of view.lines) {
    out.push(`  ${plain(line.name, 40)} · ${word(line.current)} · ${word(line.wanted)} · ${line.setBy === "" ? "-" : say(line.setBy)} · ${say(line.status)}${line.note ? ` (${plain(phrase(PHRASES_ES, line.note), 100)})` : ""} · ${plain(line.reason[spoken()], 160)}`)
  }
  if (view.obsolete.length > 0) out.push(say("obsolete", { list: view.obsolete.map((key) => plain(key, 40)).join(", ") }))
  const pending = view.lines.filter(isPending).length
  out.push(pending > 0 ? sayN(say, "pending", pending) : say("nothing"))
  return out.join("\n")
}

/** What a write did, for the person. Pure. */
export function renderResult(result: ApplyResult & { left?: readonly string[] }, verb: "apply" | "undo"): string {
  if (result.code === "nothing") return say(verb === "apply" ? "applyNothing" : "undoNothing")
  if (result.code === "busy") return say("busy")
  if (!result.written) return say("notWritten", { code: result.code, message: result.message ? `: ${plain(phrase(PHRASES_ES, result.message), 240)}` : "" })
  const list = result.changes.map((change) => (change.value === undefined ? say("removed", { name: change.name }) : `${change.name} ${word(change.value)}`)).join(", ")
  const left = result.left && result.left.length > 0 ? say("left", { list: result.left.join(", ") }) : ""
  return [say(verb === "apply" ? "written" : "undoneIn", { file: plain(result.file, 200), list, left }), say("backup", { file: plain(result.backup, 200) }), say(verb === "apply" ? "toUndo" : "toApply")].join("\n")
}

const BUSY = Symbol.for("apex.hostFlags.busy.v2")
const BUSY_STALE_MS = 30 * 60_000
/** wall: last activity (ms); at: the clock stamp of the last start or event; idleAt: the clock stamp of the session's idle hook. */
interface BusyMark { wall: number; at: number; idleAt?: number }
interface BusyState { marks: Map<string, BusyMark>; clock: number }
function busyState(): BusyState {
  const holder = globalThis as Record<symbol, BusyState | undefined>
  return (holder[BUSY] ??= { marks: new Map(), clock: 0 })
}
function stamp(): number {
  return ++busyState().clock
}
/** The session's execution started. */
function markStarted(id: string): void {
  busyState().marks.set(id, { wall: Date.now(), at: stamp() })
}
/** An event of a session at work renews its mark. Only a mark that is there: a late event after the end must not make the session busy again. */
function markAlive(id: string): void {
  const mark = busyState().marks.get(id)
  if (mark) Object.assign(mark, { wall: Date.now(), at: stamp() })
}
/** The session's execution ended. */
function markEnded(id: string): void {
  busyState().marks.delete(id)
}
/**
 * The session's idle hook ran. OpenCode 2.7.0 runs this hook before the execution's end event, and a plugin's input (apex's own idle
 * modules, a queued prompt) can keep the same execution going. So the mark is kept, and the session counts as idle only while no event
 * arrived after this stamp: a continuing execution is busy again at its next step.
 */
function markIdle(id: string): void {
  const mark = busyState().marks.get(id)
  if (mark) mark.idleAt = stamp()
}
const ALIVE = ["session.step.started", "session.step.ended", "session.tool.called", "session.tool.progress", "session.tool.success", "session.tool.failed"]

/** True while any session of this process works (events of every location). One with no activity for 30 minutes does not count: its end was missed. */
export function anyBusy(now = Date.now()): boolean {
  let busy = false
  for (const [id, mark] of busyState().marks) {
    if (now - mark.wall > BUSY_STALE_MS) {
      busyState().marks.delete(id)
      continue
    }
    if (mark.idleAt === undefined || mark.at > mark.idleAt) busy = true
  }
  return busy
}

export interface HostFlagsRegisterInput {
  readonly mode: HostFlagsMode
  readonly modules: () => Modules
  /** Where the memory is now (2.4.42). */
  readonly memoryStore?: () => "apex" | "opencode"
  /** Injected in tests. */
  readonly service?: HostFlagsService
  /** Injected in tests: the machines flag as the server reports it. */
  readonly reader?: { read(fresh?: boolean): Promise<FlagReading> }
  /** Injected in tests: the grace before an idle check runs (IDLE_GRACE_MS). */
  readonly graceMs?: number
}

/**
 * The grace after a session goes idle. A continuing execution (apex's own idle input, a queued prompt) sends its first step at once;
 * that step moves the session's stamp past its idle stamp, so the idle check after the grace sees it as busy and skips.
 */
export const IDLE_GRACE_MS = 2000

/** The machines decision: wanted or not, the reason (for the log), and the config files the host loaded. */
interface MachinesDecision {
  /** The config could not be read now: it may be readable at the next idle, so the refusal is not final. */
  readonly transient: boolean
  /** The server already reads the flag as on. */
  readonly on: boolean
  readonly wanted: boolean
  readonly reason: string
  readonly paths: readonly string[]
}

export function register(ctx: Plugin.Context, input: HostFlagsRegisterInput): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const mode = input.mode
    const service =
      input.service ??
      createHostFlags({
        globalDir: openCodeGlobalDir({ home: homedir() }),
        stateFile: join(stateDirectory(), "apex-host-flags.json"),
        env: () => process.env.OPENCODE_FLAGS,
        hostVersion: () => ctx.app?.version,
        modules: input.modules,
        ...(input.memoryStore ? { memoryStore: input.memoryStore } : {}),
        busy: () => anyBusy(),
      })

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-flags",
        description: commandText(ctx, "apex-flags"),
        execute: (command) =>
          Effect.gen(function* () {
            const action = commandArgument(command.prompt, "apex-flags").split(/\s+/)[0] || "view"
            const text = yield* Effect.promise(() => speaking(ctx, String(command.sessionID), async () => {
              // view and undo work in every mode (2.5.1): undo gives back what apex wrote, so it must work with hostFlags.mode "off".
              if (action === "undo") return renderResult(await service.undo(), "undo")
              if (action === "view") return renderView(await service.view(), mode)
              if (action === "apply") return mode === "off" ? say("modeOff") : renderResult(await service.apply(), "apply")
              return say("usage")
            }))
            yield* Effect.promise(() => sayHidden(ctx, String(command.sessionID), text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.flags] /apex-flags failed: ${String(cause)}`)))),
      })
    })
    // 2.5.1: the machines flag is apex's own write (machinesGate). It is looked at at idle in every mode, also "off"; the rest of the
    // flags only with suggest or manage. The bridge lets the machines module wait for the outcome (core/host-flag.ts).
    const reader = input.reader ?? createHostFlagReader(ctx, "machines")
    // The decision and its reason, for the log: no file contents, no secrets. CI counts with any value, also "false".
    const decide = async (): Promise<MachinesDecision> => {
      if (machinesFlagDone()) return { wanted: false, transient: false, on: false, reason: "settled earlier in this process", paths: [] }
      if (input.modules().machines !== true) return { wanted: false, transient: false, on: false, reason: "modules.machines is off", paths: [] }
      const reading = await reader.read(true)
      const summary = `flag=${reading.state} source=${reading.source} config-read=${reading.known} documented=${reading.documented} all_flags=${reading.allFlags} host=${ctx.app?.version ?? "unknown"}`
      const reason = machinesGate({ reading, ci: process.env.CI !== undefined, hostVersion: ctx.app?.version, state: await service.readState() })
      // An unreadable config (the server did not answer) can change at the next idle: only the other reasons settle "refused".
      return reason === undefined
        ? { wanted: true, transient: false, on: reading.state === "on", reason: `every condition holds (${summary})`, paths: reading.paths }
        : { wanted: false, transient: !reading.known, on: reading.state === "on", reason: `${reason} (${summary})`, paths: reading.paths }
    }
    const machinesWanted = async (): Promise<boolean> => (await decide()).wanted
    // One line per kind per process: the first decision, and a skipped idle check.
    const said = new Set<string>()
    const note = (kind: string, text: string) => {
      if (said.has(kind)) return
      said.add(kind)
      pluginLog("info", `[apex.flags] ${text}`)
    }
    installMachinesFlagBridge({ wanted: machinesWanted, inFile: () => service.machinesInFile(), remember: (key) => service.once(key) })

    yield* ctx.event
      .subscribe({ types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted", ...ALIVE] } as never)
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            const id = (event as { data?: { sessionID?: unknown } }).data?.sessionID
            if (typeof id !== "string") return
            const type = (event as { type: string }).type
            if (type === "session.execution.started") markStarted(id)
            else if (ALIVE.includes(type)) markAlive(id)
            else markEnded(id)
          }),
        ),
        Effect.forkScoped,
      )

    // The machines flag at idle. Removes apex's own value when the module is off (rule 7). Writes it once when wanted; when the
    // write stops being wanted before it is done, the machines module is told ("refused") so it does not wait forever.
    const machinesTick = async (sessionID: string) => {
      if (input.modules().machines !== true) {
        if (!(await service.readState()).flags.machines) return
        const removed = await service.apply({ automatic: true, only: MACHINES_ONLY })
        if (!removed.written && removed.code !== "nothing" && removed.code !== "busy") pluginLog("info", `[apex.flags] machines not removed (${removed.code})`)
        return
      }
      const decision = await decide()
      note("decision", `machines: ${decision.wanted ? "written when no session works" : "not written"}: ${decision.reason}`)
      if (!decision.wanted) {
        if (machinesFlagDone()) return
        // Rule: no refusal path in the machines gate tells the person the flag is off before the flag was checked, on the server
        // (decision.on) and in the config file (machinesInFile). The gate's reasons (the key apex wrote, the person's own key) are
        // exactly the cases where the flag may already be on: another process or the person wrote it, and the server lags.
        if (decision.on || (await service.machinesInFile())) {
          pluginLog("info", "[apex.flags] machines: the flag is already on (the server or the config file shows it); the tools follow")
          settleMachinesFlag("written")
          return
        }
        // An unreadable config can change at the next idle: nothing is settled then.
        if (!decision.transient) settleMachinesFlag("refused")
        return
      }
      const result = await service.apply({ automatic: true, only: MACHINES_ONLY, loaded: decision.paths })
      if (result.code === "busy") return
      if (result.written) {
        settleMachinesFlag("written")
        if (await service.once("machines-written")) await sayHidden(ctx, sessionID, speaking(ctx, sessionID, () => say("machinesWritten", { file: plain(result.file, 200) })))
        return
      }
      // Not written by this process. Another OpenCode may have written the key meanwhile: the FILE shows it (the host's own view of the
      // file lags a few seconds, so the server is not asked here). Only the code goes to the log: a message can quote config content.
      if (await service.machinesInFile()) {
        pluginLog("info", "[apex.flags] machines: the key is already in the config file (another process wrote it); the tools follow when OpenCode shows it")
        settleMachinesFlag("written")
        return
      }
      settleMachinesFlag("refused")
      pluginLog("warn", `[apex] machines: OpenCode's machines flag was not written (${result.code}); add experimental.machines to your OpenCode config`)
    }

    // At most one attempt per 10 minutes per instance, only when a session just went idle and nothing else works.
    let last = 0
    const tick = async (sessionID: string) => {
      if (anyBusy()) {
        note("busy", "idle check skipped: another session is still working")
        return
      }
      try {
        await machinesTick(sessionID)
      } catch (error) {
        pluginLog("warn", `[apex.flags] machines check failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (mode === "off") return
      if (Date.now() - last < 10 * 60_000) return
      last = Date.now()
      try {
        if (mode === "manage") {
          const result = await service.apply({ automatic: true })
          if (result.written) await sayHidden(ctx, sessionID, speaking(ctx, sessionID, () => renderResult(result, "apply")))
          else if (result.code !== "nothing" && result.code !== "busy") pluginLog("info", `[apex.flags] not written (${result.code})`)
          return
        }
        const view = await service.view()
        const pending = view.lines.filter(isPending)
        if (pending.length === 0) return
        const hash = proposalHash(pending.map((line) => ({ name: line.name, value: line.status === "will-remove" ? undefined : line.wanted })))
        if (await service.announced(hash)) return
        await sayHidden(ctx, sessionID, speaking(ctx, sessionID, () => sayN(say, "announce", pending.length)))
      } catch (error) {
        pluginLog("warn", `[apex.flags] check failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // The session that just went idle has ended its turn, or its idle hook ran before the execution's end event (OpenCode 2.7.0). The
    // stamp goes in now; the idle check runs after the grace, in a scoped fiber (it ends with the plugin's scope), so the hook returns at once.
    const scope = yield* Effect.scope
    yield* ctx.session.hook("experimental.idle", (event) => {
      const sessionID = String((event as { sessionID?: unknown }).sessionID)
      markIdle(sessionID)
      return Effect.sleep(input.graceMs ?? IDLE_GRACE_MS).pipe(
        Effect.andThen(Effect.promise(() => tick(sessionID))),
        Effect.forkIn(scope),
        Effect.asVoid,
      )
    })
  })
}
