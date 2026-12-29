/**
 * `/apex-memory-import` and the optional background import of other memory systems (2.4.16).
 *
 * Today: Claude Code (`~/.claude/projects/<slug>/memory/*.md`, core/memory-import-claude.ts). One direction only.
 * Background import is opt-in (`memory.import.claude.enabled`): first run a while after load, then every
 * `intervalMinutes`; one owner per process; never on the startup path.
 */

import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { Scope } from "effect"
import { commandArgument } from "./core/command-args.js"
import { sayHidden } from "./core/hidden-messages.js"
import { pluginLog } from "./core/plugin-log.js"
import { claudeConfigDir, formatImportReport, runClaudeImport, undoLastImport, type ClaudeImportDeps } from "./core/memory-import-claude.js"
import { outboundRedact } from "./redact.js"
import { getLearnReviewer } from "./core/learn-reviewer.js"
import { ingestTick, type MemorySourceConfig } from "./core/memory-sources.js"
import { ensureOpencodeStore, formatMigration, migrateStore, opencodeStore, undoMigration, type OpencodeStore } from "./core/memory-store.js"
import { readPointer, type ResolvedStore, type StoreSide } from "./core/memory-home.js"
import { runMemoryStoreCommand, type StoreCommandContext } from "./core/memory-store-command.js"
import { memoryText, type MemoryLang } from "./core/memory-move-text.js"
import { defaultWikiDir } from "./core/learn-librarian.js"
import { learnDirectory } from "./core/learn-store.js"
import { createHostFlag } from "./core/host-flag.js"
import { liveDir, liveStore } from "./core/memory-home.js"
import { join } from "node:path"
import { personSay } from "./core/speaking.js"
import { EN, ES } from "./core/text/memory-text.js"
import { commandText, speaking } from "./core/language.js"

const say = personSay(EN, ES)

export interface MemoryImportOptions {
  readonly wikiDir: string
  readonly claude: { readonly enabled: boolean; readonly intervalMinutes: number }
  /** `memory.sources`: the `ingest` ones are handed to the librarian in the background. */
  readonly sources?: readonly MemorySourceConfig[]
  /** Present when `memory.store` is `opencode`. */
  readonly homeStore?: OpencodeStore
  /** Test hooks for /apex-memory-store: apex's own store and the ledger folder. */
  readonly apexWikiDir?: string
  readonly apexSkillsDir?: string
  readonly stateDir?: string
  /** Test hook: where Claude's data lives. Default `claudeConfigDir()`. */
  readonly claudeDir?: string
  /** What the loader decided for `memory.store` (core/memory-home.ts resolveMemoryStore), for `/apex-memory-store status`. */
  readonly resolved?: ResolvedStore
  readonly lang?: MemoryLang
  /** Test hooks of the move (core/memory-move.ts). */
  readonly stateBase?: string
  readonly moveHook?: StoreCommandContext["hook"]
  readonly homeMemoryState?: () => Promise<"on" | "off" | "unknown">
}

const STARTUP_DELAY_MS = 20_000
const CELL_KEY = Symbol.for("apex.memory-import.v1")

interface Cell {
  owner?: symbol
  running?: boolean
}

const INGEST_KEY = Symbol.for("apex.memory-ingest.v1")
function ingestCell(): Cell {
  const holder = globalThis as Record<symbol, Cell | undefined>
  holder[INGEST_KEY] ??= {}
  return holder[INGEST_KEY]!
}

function cell(): Cell {
  const holder = globalThis as Record<symbol, Cell | undefined>
  holder[CELL_KEY] ??= {}
  return holder[CELL_KEY]!
}

/** Splits `claude --project "/a b" --dry-run` into words, honouring double quotes. */
export function splitArgs(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "")
}

export function importDeps(options: MemoryImportOptions): ClaudeImportDeps {
  return {
    wikiDir: liveDir(options.wikiDir),
    claudeDir: options.claudeDir ?? claudeConfigDir(),
    redact: (text) => outboundRedact?.(text) ?? text,
  }
}

/** The command body (pure of OpenCode): answers with the text for the person. */
export function runImportCommand(options: MemoryImportOptions, argument: string): string {
  const words = splitArgs(argument)
  if (words[0] !== "claude") return say("importUsage")
  let project: string | undefined
  let dryRun = false
  let undo = false
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!
    if (w === "--dry-run") dryRun = true
    else if (w === "--undo") undo = true
    else if (w === "--project") {
      project = words[++i]
      if (!project) return say("importUsage")
    } else return say("importUsage")
  }
  const deps = importDeps(options)
  if (undo) {
    const again = options.claude.enabled ? say("importAgain") : ""
    const done = undoLastImport(deps)
    return say("importTag", { text: `${done.message}${done.ok ? again : ""}` })
  }
  return formatImportReport(runClaudeImport(deps, { ...(project ? { project } : {}), dryRun }))
}

const storeUsage = (): string => `${memoryText().head} ${memoryText().usage}`

/**
 * `/apex-memory-store`: copies apex's memory between its own store and OpenCode's home_memory layout. A copy, never a move:
 * the source is not touched; a different file already at the destination is kept and the source goes beside it.
 */
export function runStoreCommand(options: MemoryImportOptions, argument: string): string {
  const words = splitArgs(argument)
  const stateDir = options.stateDir ?? learnDirectory()
  if (words[0] === "undo" && words.length === 1) return say("storeTag", { text: undoMigration(stateDir).message })
  // After a move the memory is managed by `move` and `back`: a plain copy into the backup folder would only confuse.
  if (words[0] === "migrate" && readPointer(options.stateBase)) return say("storeTag", { text: say("storeMoved") })
  if (words[0] !== "migrate" || (words[1] !== "opencode" && words[1] !== "apex")) return storeUsage()
  const dryRun = words.slice(2).every((w) => w === "--dry-run") ? words.includes("--dry-run") : undefined
  if (dryRun === undefined) return storeUsage()
  const oc = options.homeStore ?? opencodeStore()
  const apexSide = { wikiDir: options.apexWikiDir ?? defaultWikiDir(), skillsDir: options.apexSkillsDir ?? join(learnDirectory(), "skills") }
  const ocSide = { wikiDir: oc.memoryDir, skillsDir: oc.skillsDir }
  const toOpencode = words[1] === "opencode"
  const report = migrateStore(toOpencode ? apexSide : ocSide, toOpencode ? ocSide : apexSide, { dryRun, stateDir, label: toOpencode ? "apex" : "opencode" })
  return formatMigration(report, toOpencode ? "apex → opencode" : "opencode → apex")
}

function storeSides(options: MemoryImportOptions): { apex: StoreSide; opencode: StoreSide; oc: OpencodeStore } {
  const oc = options.homeStore ?? opencodeStore()
  return {
    apex: { store: "apex", wikiDir: options.apexWikiDir ?? defaultWikiDir(), skillsDir: options.apexSkillsDir ?? join(learnDirectory(), "skills") },
    opencode: { store: "opencode", wikiDir: oc.memoryDir, skillsDir: oc.skillsDir },
    oc,
  }
}

/** `/apex-memory-store` in full: status, move, back, undo of a move, and the 2.4.41 `migrate` / undo of a copy. */
export async function runStoreCommandAsync(options: MemoryImportOptions, argument: string): Promise<string> {
  const words = splitArgs(argument)
  const sides = storeSides(options)
  const ctx: StoreCommandContext = {
    apex: sides.apex,
    opencode: sides.opencode,
    resolved: options.resolved ?? { store: options.homeStore ? "opencode" : "apex", source: "config" },
    ...(options.lang ? { lang: options.lang } : {}),
    ...(options.stateBase ? { stateBase: options.stateBase } : {}),
    ...(options.homeMemoryState ? { homeMemory: options.homeMemoryState } : {}),
    ...(options.moveHook ? { hook: options.moveHook } : {}),
    prepare: (side) => {
      if (side.store === "opencode") ensureOpencodeStore(sides.oc)
    },
  }
  return (await runMemoryStoreCommand(ctx, words)) ?? runStoreCommand(options, argument)
}

export function register(ctx: Plugin.Context, options: MemoryImportOptions): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const homeMemory = createHostFlag(ctx, "home_memory")
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-memory-import",
        description: commandText(ctx, "apex-memory-import"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const text = yield* Effect.sync(() => speaking(ctx, sessionID, () => {
              try {
                return runImportCommand(options, commandArgument(input.prompt, "apex-memory-import"))
              } catch (error) {
                return say("importFailed", { error: String(error instanceof Error ? error.message : error) })
              }
            }))
            yield* Effect.promise(() => sayHidden(ctx, sessionID, text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.memory-import] command failed: ${String(cause)}`)))),
      })
    })

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-memory-store",
        description: commandText(ctx, "apex-memory-store"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const text = yield* Effect.promise(() => speaking(ctx, sessionID, async () => {
              try {
                return await runStoreCommandAsync({ ...options, homeMemoryState: options.homeMemoryState ?? (() => homeMemory()) }, commandArgument(input.prompt, "apex-memory-store"))
              } catch (error) {
                return say("storeTag", { text: say("moveProblem", { text: String(error instanceof Error ? error.message : error) }).trim() })
              }
            }))
            yield* Effect.promise(() => sayHidden(ctx, sessionID, text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.memory-import] store command failed: ${String(cause)}`)))),
      })
    })

    // Where the memory is, asked at every tick: it can move while this process runs.
    // No second writer: with OpenCode's home_memory on, the automatic imports below do not run.
    const writersBlocked = async (): Promise<boolean> => liveStore(options.homeStore ? "opencode" : "apex", options.stateBase) === "opencode" && (await homeMemory()) === "on"

    // Ingest of memory.sources: bounded ticks (two files at most), after the startup, one owner per process.
    if ((options.sources ?? []).some((s) => s.mode === "ingest") && ingestCell().owner === undefined) {
      const ingest = ingestCell()
      const owner = Symbol("memory-ingest-owner")
      ingest.owner = owner
      const tick = (): void => {
        const send = getLearnReviewer()
        if (!send || ingest.running) return
        ingest.running = true
        void writersBlocked().then((blocked) => (blocked ? undefined : ingestTick({
          sources: () => options.sources ?? [],
          wikiDir: liveDir(options.wikiDir),
          redact: (text) => outboundRedact?.(text) ?? text,
          send: (job) => send({ rootID: "apex_ingest", label: job.label, text: job.text }),
        })))
          .then((r) => {
            if (r && r.sent.length + r.skipped.length > 0) pluginLog("info", `[apex.memory-sources] ingest: ${r.sent.length} sent to the librarian, ${r.skipped.length} skipped, ${r.pending} pending`)
          })
          .catch((error: unknown) => console.error(`[apex.memory-sources] ingest failed: ${String(error)}`))
          .finally(() => {
            ingest.running = false
          })
      }
      const first = setTimeout(tick, 90_000)
      const every = setInterval(tick, 30 * 60_000)
      for (const timer of [first, every]) (timer as { unref?: () => void }).unref?.()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          clearTimeout(first)
          clearInterval(every)
          if (ingest.owner === owner) ingest.owner = undefined
        }),
      )
    }

    if (!options.claude.enabled) return
    const state = cell()
    if (state.owner !== undefined) return
    const owner = Symbol("memory-import-owner")
    state.owner = owner
    const tick = (): void => {
      if (state.running) return
      state.running = true
      void writersBlocked().then((blocked) => {
        try {
          if (blocked) return
          runBackground()
        } finally {
          state.running = false
        }
      })
    }
    const runBackground = (): void => {
      try {
        const report = runClaudeImport(importDeps(options))
        const c = report.counts
        if (c.new + c.updated + c["source-deleted"] > 0) pluginLog("info", `[apex.memory-import] claude: ${c.new} new, ${c.updated} updated, ${c["source-deleted"]} source(s) deleted`)
      } catch (error) {
        console.error(`[apex.memory-import] background import failed: ${String(error)}`)
      } finally {
        state.running = false
      }
    }
    const startup = setTimeout(tick, STARTUP_DELAY_MS)
    const interval = setInterval(tick, Math.max(5, options.claude.intervalMinutes) * 60_000)
    for (const timer of [startup, interval]) (timer as { unref?: () => void }).unref?.()
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        clearTimeout(startup)
        clearInterval(interval)
        if (state.owner === owner) state.owner = undefined
      }),
    )
  })
}
