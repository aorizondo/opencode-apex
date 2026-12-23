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

export interface MemoryImportOptions {
  readonly wikiDir: string
  readonly claude: { readonly enabled: boolean; readonly intervalMinutes: number }
  /** `memory.sources`: the `ingest` ones are handed to the librarian in the background. */
  readonly sources?: readonly MemorySourceConfig[]
  /** Test hook: where Claude's data lives. Default `claudeConfigDir()`. */
  readonly claudeDir?: string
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

export const USAGE = "[apex · memory import] usage: /apex-memory-import claude [--project <dir>] [--dry-run] | claude --undo"

export function importDeps(options: MemoryImportOptions): ClaudeImportDeps {
  return {
    wikiDir: options.wikiDir,
    claudeDir: options.claudeDir ?? claudeConfigDir(),
    redact: (text) => outboundRedact?.(text) ?? text,
  }
}

/** The command body (pure of OpenCode): answers with the text for the person. */
export function runImportCommand(options: MemoryImportOptions, argument: string): string {
  const words = splitArgs(argument)
  if (words[0] !== "claude") return USAGE
  let project: string | undefined
  let dryRun = false
  let undo = false
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!
    if (w === "--dry-run") dryRun = true
    else if (w === "--undo") undo = true
    else if (w === "--project") {
      project = words[++i]
      if (!project) return USAGE
    } else return USAGE
  }
  const deps = importDeps(options)
  if (undo) return `[apex · memory import claude] ${undoLastImport(deps).message}`
  return formatImportReport(runClaudeImport(deps, { ...(project ? { project } : {}), dryRun }))
}

export function register(ctx: Plugin.Context, options: MemoryImportOptions): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-memory-import",
        description: "Import Claude Code memories into the wiki: `claude [--project <dir>] [--dry-run]`, `claude --undo` (apex only reads ~/.claude)",
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const text = yield* Effect.sync(() => {
              try {
                return runImportCommand(options, commandArgument(input.prompt, "apex-memory-import"))
              } catch (error) {
                return `[apex · memory import] failed: ${String(error instanceof Error ? error.message : error)}`
              }
            })
            yield* Effect.promise(() => sayHidden(ctx, sessionID, text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.memory-import] command failed: ${String(cause)}`)))),
      })
    })

    // Ingest of memory.sources: bounded ticks (two files at most), after the startup, one owner per process.
    if ((options.sources ?? []).some((s) => s.mode === "ingest") && ingestCell().owner === undefined) {
      const ingest = ingestCell()
      const owner = Symbol("memory-ingest-owner")
      ingest.owner = owner
      const tick = (): void => {
        const send = getLearnReviewer()
        if (!send || ingest.running) return
        ingest.running = true
        void ingestTick({
          sources: () => options.sources ?? [],
          wikiDir: options.wikiDir,
          redact: (text) => outboundRedact?.(text) ?? text,
          send: (job) => send({ rootID: "apex_ingest", label: job.label, text: job.text }),
        })
          .then((r) => {
            if (r.sent.length + r.skipped.length > 0) pluginLog("info", `[apex.memory-sources] ingest: ${r.sent.length} sent to the librarian, ${r.skipped.length} skipped, ${r.pending} pending`)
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
