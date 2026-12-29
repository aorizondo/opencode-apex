/**
 * Host flags module (2.4.42, docs/HOST-FLAGS.md): `/apex-flags` and the automatic proposal or write of OpenCode's `experimental.*` flags.
 * The policy is core/host-flags-table.ts, the planning and writing core/host-flags.ts. With `hostFlags.mode` "off" (default) this module
 * registers only the command, which answers that the mode is off; it reads and writes nothing.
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
import { createHostFlags, proposalHash, type ApplyResult, type FlagLine, type HostFlagsMode, type HostFlagsService, type Modules, type View } from "./core/host-flags.js"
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
    plan: on("plan", true, "plan"),
    compaction: on("idleCompact", idleCompactDefault, "idle compact"),
    memory: on("advisor", true, "advisor") && (config.advisor?.learn?.enabled ?? true) && !failed.has("memory tools"),
    credInject:
      on("cred", true, "cred") && on("redact", true, "redact") && (config.redact?.mode ?? "strict") === "strict" && (config.cred?.kdbx?.enabled ?? false) && (config.cred?.env?.inject ?? false),
    swarm: on("swarm", true, "swarm"),
  }
}

const plain = (text: unknown, max = 160) => String(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, max)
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

const BUSY = Symbol.for("apex.hostFlags.busy.v1")
const BUSY_STALE_MS = 30 * 60_000
function busyMap(): Map<string, number> {
  const holder = globalThis as Record<symbol, Map<string, number> | undefined>
  return (holder[BUSY] ??= new Map())
}
/** Events of a session at work: they renew its mark, so a turn of hours still counts as busy. */
const ALIVE = ["session.step.started", "session.step.ended", "session.tool.called", "session.tool.progress", "session.tool.success", "session.tool.failed"]

/** True while any session of this process works (events of every location). One with no activity for 30 minutes does not count: its end was missed. */
export function anyBusy(now = Date.now()): boolean {
  for (const [id, at] of busyMap()) {
    if (now - at > BUSY_STALE_MS) busyMap().delete(id)
  }
  return busyMap().size > 0
}

export interface HostFlagsRegisterInput {
  readonly mode: HostFlagsMode
  readonly modules: () => Modules
  /** Where the memory is now (2.4.42). */
  readonly memoryStore?: () => "apex" | "opencode"
  /** Injected in tests. */
  readonly service?: HostFlagsService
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
              if (mode === "off") return say("modeOff")
              if (action === "apply") return renderResult(await service.apply(), "apply")
              if (action === "undo") return renderResult(await service.undo(), "undo")
              if (action !== "view") return say("usage")
              return renderView(await service.view(), mode)
            }))
            yield* Effect.promise(() => sayHidden(ctx, String(command.sessionID), text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.flags] /apex-flags failed: ${String(cause)}`)))),
      })
    })
    if (mode === "off") return

    yield* ctx.event
      .subscribe({ types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.deleted", ...ALIVE] } as never)
      .pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            const id = (event as { data?: { sessionID?: unknown } }).data?.sessionID
            if (typeof id !== "string") return
            const type = (event as { type: string }).type
            if (type === "session.execution.started") busyMap().set(id, Date.now())
            // Only a mark that is there: a late event after the end must not make the session busy again.
            else if (ALIVE.includes(type)) busyMap().has(id) && busyMap().set(id, Date.now())
            else busyMap().delete(id)
          }),
        ),
        Effect.forkScoped,
      )

    // At most one attempt per 10 minutes per instance, only when a session just went idle and nothing else works.
    let last = 0
    const tick = async (sessionID: string) => {
      if (Date.now() - last < 10 * 60_000 || anyBusy()) return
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
    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.sync(() => {
        void tick(String((event as { sessionID?: unknown }).sessionID))
      }),
    )
  })
}

