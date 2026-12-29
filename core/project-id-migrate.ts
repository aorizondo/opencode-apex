/**
 * Project id migration (2.5): OpenCode 2.7 gives a git project a new id (a hash of its normalized remote, lowercased for
 * GitHub, GitLab, Bitbucket and Azure). OpenCode moves its own rows and archives the legacy project row, but apex's
 * per-project files are keyed by the id and stay behind. This module moves them once, to the new id:
 *   - the personal layer folder `<global>/project/<old>` (apex.jsonc, skills) becomes `<global>/project/<new>`;
 *   - the grants file of the key `project:<old>` (core/grants.ts grantsFile) is renamed to the key `project:<new>`.
 * A move happens only when the source exists and the target does not. Nothing is deleted or overwritten, a second run
 * finds nothing left to move, and a failure is logged, never thrown into plugin load.
 *
 * Pairing: an ARCHIVED project and the LIVE git project with the same canonical folder are the same project. Ambiguous
 * (two live candidates) and non-git folders pair with nothing.
 *
 * Pure functions first (parseProjectRows, pairIdChanges, planMigration, applyMigration); migrateProjectIds runs them
 * with injectable effects; registerProjectIdMigration runs it at startup and on `worktree.resolved` (OpenCode's event
 * after a project resolves to a new id, packages/schema/src/worktree.ts).
 */

import { existsSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import { Buffer } from "node:buffer"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { openCodeGlobalDir } from "./config.js"
import { grantsFile } from "./grants.js"
import { personalProjectDir, isProjectless, usableProjectId } from "./project-config.js"
import { readServerPassword, resolveServerEndpoint, type ServerEndpoint } from "./server-endpoint.js"
import { pluginLog } from "./plugin-log.js"

/** One project as OpenCode's `GET /api/project?archived=true` lists it (only the fields used here). */
export interface ProjectRow {
  readonly id: string
  readonly canonical: string
  readonly vcs?: string
  readonly archived: boolean
}

/** An archived project id that now has a live git project at the same folder. */
export interface IdChange {
  readonly from: string
  readonly to: string
  readonly canonical: string
}

/** One planned move: a personal layer folder or a grants file, from an old path to a new one. */
export interface MigrationStep {
  readonly kind: "dir" | "grants"
  readonly from: string
  readonly to: string
}

export type LogLevel = "info" | "warn"

const normalizeFolder = (folder: string): string => folder.replace(/[\\/]+$/, "")

/** Rows of the project list body; a row without the fields it needs is dropped. */
export function parseProjectRows(body: unknown): ProjectRow[] {
  if (!Array.isArray(body)) return []
  return body.flatMap((item): ProjectRow[] => {
    if (typeof item !== "object" || item === null) return []
    const row = item as Record<string, unknown>
    const time = typeof row.time === "object" && row.time !== null ? (row.time as Record<string, unknown>) : {}
    if (typeof row.id !== "string" || typeof row.canonical !== "string") return []
    return [
      {
        id: row.id,
        canonical: normalizeFolder(row.canonical),
        ...(typeof row.vcs === "string" ? { vcs: row.vcs } : {}),
        archived: typeof time.archived === "number",
      },
    ]
  })
}

/**
 * Pairs each archived project with the one live git project at its folder. Same id, a non-usable id, or a projectless
 * id (`global`, `scratch-*`) give no pair. Two live git projects at one folder give no pair (ambiguous).
 */
export function pairIdChanges(input: readonly ProjectRow[]): IdChange[] {
  const rows = input.map((row) => ({ ...row, canonical: normalizeFolder(row.canonical) }))
  const changes: IdChange[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row.archived || row.canonical.length === 0) continue
    const live = rows.filter((other) => !other.archived && other.vcs === "git" && other.canonical === row.canonical)
    if (live.length !== 1) continue
    const target = live[0]
    if (!target) continue
    if (target.id === row.id || !usableProjectId(row.id) || !usableProjectId(target.id)) continue
    if (isProjectless(row.id) || isProjectless(target.id)) continue
    if (seen.has(row.id)) continue
    seen.add(row.id)
    changes.push({ from: row.id, to: target.id, canonical: row.canonical })
  }
  return changes
}

export interface PlanPaths {
  readonly globalDir: string
  /** Base of the grants store; undefined = OpenCode's state dir, as core/grants.ts. */
  readonly grantsBase?: string
  readonly exists: (path: string) => boolean
}

/** Steps for the changes: a move only when the source exists and the target does not. Pure apart from `exists`. */
export function planMigration(changes: readonly IdChange[], paths: PlanPaths): MigrationStep[] {
  const steps: MigrationStep[] = []
  for (const change of changes) {
    if (change.from === change.to) continue
    const srcDir = personalProjectDir(paths.globalDir, change.from)
    const dstDir = personalProjectDir(paths.globalDir, change.to)
    if (srcDir && dstDir && paths.exists(srcDir) && !paths.exists(dstDir)) {
      steps.push({ kind: "dir", from: srcDir, to: dstDir })
    }
    const srcGrants = grantsFile(`project:${change.from}`, paths.grantsBase)
    const dstGrants = grantsFile(`project:${change.to}`, paths.grantsBase)
    if (paths.exists(srcGrants) && !paths.exists(dstGrants)) {
      steps.push({ kind: "grants", from: srcGrants, to: dstGrants })
    }
  }
  return steps
}

export interface ApplyDeps {
  readonly exists: (path: string) => boolean
  readonly rename: (from: string, to: string) => void
  readonly log: (level: LogLevel, text: string) => void
}

/**
 * Applies the steps. Source and target are checked again right before each rename (another plugin instance may have
 * moved it already). Never throws: a failed rename is logged and the next step runs.
 */
export function applyMigration(steps: readonly MigrationStep[], deps: ApplyDeps): { moved: number; failed: number } {
  let moved = 0
  let failed = 0
  for (const step of steps) {
    try {
      if (!deps.exists(step.from) || deps.exists(step.to)) continue
      deps.rename(step.from, step.to)
      moved++
      deps.log("info", `[apex.projects] moved ${step.kind} ${step.from} -> ${step.to}`)
    } catch (error) {
      failed++
      deps.log("warn", `[apex.projects] could not move ${step.kind} ${step.from} -> ${step.to}: ${String(error)}`)
    }
  }
  return { moved, failed }
}

/** Pairs, plans and applies the moves for one project list. Never throws. */
export function migrateProjectIds(
  rows: readonly ProjectRow[],
  deps: {
    readonly globalDir: string
    readonly grantsBase?: string
    readonly exists?: (path: string) => boolean
    readonly rename?: (from: string, to: string) => void
    readonly log?: (level: LogLevel, text: string) => void
  },
): { changes: number; moved: number; failed: number } {
  const log = deps.log ?? ((level: LogLevel, text: string) => pluginLog(level, text))
  try {
    const changes = pairIdChanges(rows)
    const exists = deps.exists ?? existsSync
    const steps = planMigration(changes, { globalDir: deps.globalDir, grantsBase: deps.grantsBase, exists })
    const result = applyMigration(steps, { exists, rename: deps.rename ?? renameSync, log })
    return { changes: changes.length, ...result }
  } catch (error) {
    log("warn", `[apex.projects] id migration skipped: ${String(error)}`)
    return { changes: 0, moved: 0, failed: 0 }
  }
}

/** What a run needs from its host; the defaults are the live server, the environment and OpenCode's folders. Tests inject them. */
export interface MigrationRunDeps {
  readonly endpoint?: ServerEndpoint
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly globalDir?: string
  readonly grantsBase?: string
}

/**
 * The project list of this server (archived included), or undefined when the server cannot be reached. A server without
 * a password takes requests without credentials (packages/server authorization), so the header is sent only with one.
 */
async function fetchProjectRows(directory: string, deps: MigrationRunDeps = {}): Promise<ProjectRow[] | undefined> {
  const endpoint = deps.endpoint ?? resolveServerEndpoint({ directory })
  const password = readServerPassword(endpoint.auth.password, deps.env)
  if (!endpoint.baseUrl) return undefined
  const response = await (deps.fetch ?? fetch)(`${endpoint.baseUrl.replace(/\/+$/, "")}/api/project?archived=true`, {
    headers: password ? { authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${password}`).toString("base64")}` } : {},
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) return undefined
  return parseProjectRows(await response.json())
}

/** One run against the live server. Overlapping calls share the running one. Never throws. */
let inFlight: Promise<void> | undefined
export function runProjectIdMigration(directory: string, deps: MigrationRunDeps = {}): Promise<void> {
  if (inFlight) return inFlight
  inFlight = (async () => {
    try {
      const rows = await fetchProjectRows(directory, deps)
      if (rows) migrateProjectIds(rows, { globalDir: deps.globalDir ?? openCodeGlobalDir({ home: homedir() }), grantsBase: deps.grantsBase })
    } catch (error) {
      pluginLog("warn", `[apex.projects] id migration skipped: ${String(error)}`)
    } finally {
      inFlight = undefined
    }
  })()
  return inFlight
}

/** Registration: one run at startup and one per `worktree.resolved` event. Plugin load never waits for it. */
export function registerProjectIdMigration(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const directory: string = ctx.location?.directory ?? process.cwd()
    yield* Effect.sync(() => {
      void runProjectIdMigration(directory)
    })
    yield* ctx.event.subscribe({ types: ["worktree.resolved"] } as never).pipe(
      Stream.runForEach(() =>
        Effect.sync(() => {
          void runProjectIdMigration(directory)
        }),
      ),
      Effect.forkScoped,
    )
  })
}