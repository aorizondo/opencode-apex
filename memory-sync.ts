/**
 * Memory sync module (docs/MEMORY-SYNC.md, design in docs/design/MEMORY-SYNC.md): keeps the wiki in a git repo the
 * person chooses, so several machines share one memory. Opt-in (`modules.memorySync`).
 *
 * This file is the plugin side: timers, the `/memory-sync` command and the notice on auth failure. The cycle itself
 * is core/memory-sync-cycle.ts (git in core/memory-sync-git.ts, merge in core/memory-sync.ts).
 *
 * Triggers: startup, every `intervalMinutes`, 2 minutes after the last wiki write (1-minute tick), and the command.
 * Timers are unref'd and cleared when the plugin scope closes.
 */

import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { Scope } from "effect"
import { hostname } from "node:os"
import { memorySyncRepoError } from "./core/config.js"
import { commandArgument } from "./core/command-args.js"
import { sayHidden } from "./core/hidden-messages.js"
import { pluginLog } from "./core/plugin-log.js"
import {
  memorySyncDirectory,
  makeSecretScanner,
  newestSyncedMtime,
  readSyncState,
  runCycle,
  statusText,
  syncsDocs,
  type CycleResult,
  type CycleTrigger,
  type SyncConfig,
  type SyncPaths,
} from "./core/memory-sync-cycle.js"
import { isConsolidationActive } from "./learn.js"
import { liveDir, readPointer } from "./core/memory-home.js"
import { redactHandler } from "./redact.js"
import { personSay, phrase } from "./core/speaking.js"
import { EN, ES, PHRASES_ES } from "./core/text/memory-text.js"
import { commandText, speaking } from "./core/language.js"

const say = personSay(EN, ES)

export interface MemorySyncOptions {
  repo?: string
  branch?: string
  dir?: string
  intervalMinutes?: number
  machine?: string
  /** The local wiki (`advisor.learn.wiki.dir`, default `defaultWikiDir()`). */
  wikiDir: string
  /** The OpenCode workspace docs/ folder (`memory.store: "opencode"`): synced as `docs/`. Never scripts/. */
  docsDir?: string
  /** The store this process started with: `docsDir` counts only while memory is in OpenCode's folder. */
  store?: "apex" | "opencode"
}

/** How long after the last wiki write the write trigger fires, and how often it looks. */
export const WRITE_QUIET_MS = 2 * 60_000
export const WRITE_TICK_MS = 60_000
const STARTUP_DELAY_MS = 5_000

/** Shown in `/memory-sync status` and in the state file when the machine only pulls. */
export const PUSH_DISABLED_NO_REDACT = "redact module off"

const CELL_KEY = Symbol.for("apex.memory-sync.v1")

interface SyncCell {
  /** The plugin instance that owns the timers (one per process: every instance would repeat the same work). */
  owner?: symbol
  running: Promise<CycleResult> | undefined
  /** Notice for the person, delivered on the next idle root session. */
  notice?: string
  handledMtime: number
  /** The pull-only warning is logged once per process. */
  warnedNoRedact?: boolean
}

function defaultCell(): SyncCell {
  const holder = globalThis as Record<symbol, SyncCell | undefined>
  holder[CELL_KEY] ??= { running: undefined, handledMtime: 0 }
  return holder[CELL_KEY]!
}

/** Machine name for commits: letters, digits, dot, dash and underscore only. */
export function machineName(configured: string | undefined, host: string = hostname()): string {
  const clean = (configured || host).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "")
  return clean === "" ? "apex" : clean.slice(0, 64)
}

/** `SyncConfig` from the options, or the reason the module cannot start. */
export function syncConfigFrom(options: MemorySyncOptions): { config: SyncConfig } | { error: string } {
  if (!options.repo) return { error: "memorySync.repo is required when modules.memorySync is on" }
  const problem = memorySyncRepoError(options.repo)
  if (problem) return { error: `memorySync.repo ${problem}` }
  return {
    config: {
      repo: options.repo,
      branch: options.branch ?? "main",
      dir: options.dir ?? "wiki",
      machine: machineName(options.machine),
      intervalMinutes: Math.max(5, options.intervalMinutes ?? 15),
    },
  }
}

export interface SyncController {
  /** Runs a cycle now (single-flight inside this process). */
  run(trigger: CycleTrigger, force?: boolean): Promise<CycleResult>
  status(): string
  /** One tick of the write trigger: runs a cycle when the wiki changed and was quiet for 2 minutes. */
  writeTick(now?: number): Promise<CycleResult | undefined>
}

export function createController(
  config: SyncConfig,
  paths: SyncPaths,
  cell: SyncCell,
  log: (level: "info" | "warn" | "error", text: string) => void,
  extra: { gitTimeoutMs?: number; redactOn?: () => boolean } = {},
): SyncController {
  const scan = makeSecretScanner((text) => redactHandler?.({ text, mode: "strict" })?.redacted)
  // Without the redact engine the outgoing scan only sees [SECRET: markers, so nothing may leave the machine: pull only.
  const redactOn = extra.redactOn ?? (() => redactHandler != null)
  const pushDisabled = (): string | undefined => {
    if (redactOn()) return undefined
    if (!cell.warnedNoRedact) {
      cell.warnedNoRedact = true
      log("warn", "the redact module is off: sync is pull-only (nothing is pushed). Turn modules.redact on to push.")
    }
    return PUSH_DISABLED_NO_REDACT
  }
  const run = (trigger: CycleTrigger, force = false): Promise<CycleResult> => {
    if (cell.running) return Promise.resolve({ status: "skipped", detail: "a sync is already running", added: 0, removed: 0 })
    const seen = newestSyncedMtime(paths.wikiDir)
    const started = runCycle(
      config,
      paths,
      {
        log,
        busy: () => isConsolidationActive(),
        scan,
        pushDisabled,
        alert: (text) => {
          // A cycle can have more than one thing to say, and each is said once: none may replace another that nobody saw yet.
          cell.notice = cell.notice ? `${cell.notice}\n${text}` : text
        },
        ...(extra.gitTimeoutMs !== undefined ? { gitTimeoutMs: extra.gitTimeoutMs } : {}),
      },
      { trigger, force },
    )
      .then((result) => {
        // The write trigger must not chase this cycle's own writes; a skipped cycle did nothing, so it is retried.
        if (result.status !== "skipped") cell.handledMtime = Math.max(cell.handledMtime, seen, result.appliedMtime ?? 0)
        return result
      })
      .finally(() => {
        cell.running = undefined
      })
    cell.running = started
    return started
  }
  return {
    run,
    status: () => {
      // Which folder this machine syncs (2.4.42): the one the memory is in now, and whether its docs/ go along.
      const pointer = readPointer()
      const where = `\n${say("localStore", { where: pointer ? `${pointer.store} (${liveDir(paths.wikiDir)})` : paths.wikiDir, docs: say(syncsDocs(paths) ? "docsOn" : "docsOff") })}`
      return statusText(config, readSyncState(paths.stateDir), Date.now(), cell.running !== undefined, redactOn() ? "" : PUSH_DISABLED_NO_REDACT) + where
    },
    writeTick: async (now = Date.now()) => {
      const newest = newestSyncedMtime(paths.wikiDir)
      if (newest <= cell.handledMtime || now - newest < WRITE_QUIET_MS) return undefined
      return run("write")
    },
  }
}

/** Text the command answers with after a cycle. */
export function resultText(result: CycleResult): string {
  return say("syncResult", { status: say(`status.${result.status}`), detail: phrase(PHRASES_ES, result.detail) })
}

export function register(ctx: Plugin.Context, options: MemorySyncOptions): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const parsed = syncConfigFrom(options)
    if ("error" in parsed) {
      yield* Effect.logError(`[apex.memory-sync] off: ${parsed.error}`)
      return
    }
    const { config } = parsed
    const paths: SyncPaths = { wikiDir: options.wikiDir, stateDir: memorySyncDirectory(), ...(options.docsDir ? { docsDir: options.docsDir } : {}), ...(options.store ? { store: options.store } : {}) }
    const cell = defaultCell()
    const log = (level: "info" | "warn" | "error", text: string) => pluginLog(level, `[apex.memory-sync] ${text}`)
    const controller = createController(config, paths, cell, log)

    // Notice to the person (the server plugin has no toast): left in the next idle root session, person-only.
    yield* ctx.session.hook("experimental.idle", (idle) =>
      Effect.promise(async () => {
        try {
          if (!cell.notice) return
          const sessionID = String(idle.sessionID)
          const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).catch(() => undefined)) as { parentID?: unknown } | undefined
          if (!info || info.parentID != null) return
          const text = cell.notice
          cell.notice = undefined
          await sayHidden(ctx, sessionID, speaking(ctx, sessionID, () => say("syncTag", { text: text.split("\n").map((line) => phrase(PHRASES_ES, line)).join("\n") })))
        } catch (error) {
          console.error(`[apex.memory-sync] notice not delivered: ${String(error)}`)
        }
      }),
    )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "memory-sync",
        description: commandText(ctx, "memory-sync"),
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const argument = commandArgument(input.prompt, "memory-sync").trim().toLowerCase()
            const text = yield* Effect.promise(() => speaking(ctx, sessionID, async () => {
              if (argument === "" || argument === "status") return controller.status()
              if (argument === "now") return resultText(await controller.run("command"))
              if (argument === "force") return resultText(await controller.run("command", true))
              return say("syncUsage")
            }))
            yield* Effect.promise(() => sayHidden(ctx, sessionID, text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`[apex.memory-sync] /memory-sync failed: ${String(cause)}`)))),
      })
    })

    // Only one instance per process owns the timers; the others just serve the command.
    if (cell.owner !== undefined) {
      yield* Effect.logInfo("[apex.memory-sync] timers already run in this process")
      return
    }
    const owner = Symbol("memory-sync-owner")
    cell.owner = owner
    cell.handledMtime = newestSyncedMtime(paths.wikiDir)

    const tick = (trigger: CycleTrigger) => {
      void controller.run(trigger).catch((error: unknown) => console.error(`[apex.memory-sync] cycle failed: ${String(error)}`))
    }
    const startup = setTimeout(() => tick("startup"), STARTUP_DELAY_MS)
    const interval = setInterval(() => tick("interval"), config.intervalMinutes * 60_000)
    const writes = setInterval(() => {
      void controller.writeTick().catch((error: unknown) => console.error(`[apex.memory-sync] write tick failed: ${String(error)}`))
    }, WRITE_TICK_MS)
    for (const timer of [startup, interval, writes]) (timer as { unref?: () => void }).unref?.()
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        clearTimeout(startup)
        clearInterval(interval)
        clearInterval(writes)
        if (cell.owner === owner) cell.owner = undefined
      }),
    )

    yield* Effect.logInfo(`[apex.memory-sync] on: ${config.machine} ↔ ${config.repo} (${config.branch}:${config.dir}) every ${config.intervalMinutes} min`)
  })
}
