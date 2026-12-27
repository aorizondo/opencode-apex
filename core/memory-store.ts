/**
 * `memory.store` (2.4.16): where apex keeps its memory.
 *
 * `apex` (default): `<state>/apex/wiki` (entities/, log/, orders.json), as before.
 * `opencode`: the layout OpenCode's `home_memory` feature uses (packages/core/src/plugin/home-memory.ts, v2.6.6):
 *   `<XDG_DATA_HOME or ~/.local/share>/opencode/files/` with `memory/`, `memory/projects/<name>/`, `docs/`, `scripts/`,
 *   and skills in `<config>/skills/<name>/SKILL.md`. OpenCode's folder has no fixed file format inside `memory/` (free
 *   Markdown, "small and well named"), so apex's wiki lives INSIDE it: `memory/entities/<Name>.md`, `memory/log/YYYY-MM.md`,
 *   `memory/orders.json`. Turning apex off and `home_memory` on (or back) finds the same files. `memory/projects/` is OpenCode's
 *   own convention for per-project notes and is left alone (apex keeps its project entities in entities/).
 *
 * Migration between the two is a COPY (never a move, never a delete of the source), keeps both on a conflict, records what it
 * created and can be undone (it then removes only files it created and nobody edited since).
 */

import { createHash } from "node:crypto"
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { writeAtomic } from "./wiki.js"
import { personSay, phrase } from "./speaking.js"
import { EN, ES, PHRASES_ES } from "./text/memory-text.js"

const say = personSay(EN, ES)

export interface OpencodeStore {
  readonly filesDir: string
  readonly memoryDir: string
  readonly docsDir: string
  readonly scriptsDir: string
  readonly skillsDir: string
}

/** OpenCode's own paths: data `<XDG_DATA_HOME>/opencode`, config `OPENCODE_CONFIG_DIR` or `<XDG_CONFIG_HOME>/opencode`. */
export function opencodeStore(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): OpencodeStore {
  const data = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode")
  const config = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode")
  const filesDir = join(data, "files")
  return { filesDir, memoryDir: join(filesDir, "memory"), docsDir: join(filesDir, "docs"), scriptsDir: join(filesDir, "scripts"), skillsDir: join(config, "skills") }
}

/** The folders `home_memory` prepares, so either side finds them. */
export function ensureOpencodeStore(store: OpencodeStore): void {
  for (const dir of [store.memoryDir, join(store.memoryDir, "projects"), store.docsDir, store.scriptsDir, store.skillsDir]) mkdirSync(dir, { recursive: true })
}

// ---------------------------------------------------------------------------
// Migration by copy
// ---------------------------------------------------------------------------

export interface MigrationSide {
  /** `<dir>/entities`, `<dir>/log`, `<dir>/orders.json`. */
  readonly wikiDir: string
  /** Folder of `<id>/SKILL.md` learned skills (apex's store, or OpenCode's skills folder). Optional. */
  readonly skillsDir?: string
}

export interface MigrationManifest {
  readonly at: number
  readonly from: string
  readonly to: string
  /** Files created (absolute path → sha256 of what was written). */
  readonly created: Record<string, string>
  readonly kept: string[]
}

export interface MigrationReport {
  readonly dryRun: boolean
  readonly copied: string[]
  readonly identical: number
  /** Destination file differed: the source was copied beside it as `<name>.from-<label>.<ext>`. */
  readonly conflicts: string[]
  readonly skipped: string[]
}

const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex")

function listFiles(dir: string, ext: RegExp, links: string[], depth = 0): string[] {
  let names: string[]
  try {
    names = readdirSync(dir).sort()
  } catch {
    return []
  }
  const out: string[] = []
  for (const name of names) {
    if (name.startsWith(".")) continue
    const full = join(dir, name)
    try {
      const info = lstatSync(full)
      if (info.isSymbolicLink()) {
        links.push(full)
        continue
      }
      if (info.isDirectory()) {
        if (depth < 2) out.push(...listFiles(full, ext, links, depth + 1).map((f) => join(name, f)))
      } else if (ext.test(name)) out.push(name)
    } catch {
      // gone while listing
    }
  }
  return out
}

/** Files to copy, relative to each side's root: `wiki/<rel>` and `skill/<id>/SKILL.md`. `links`: what is left out for being a link. */
function sources(side: MigrationSide, links: string[]): { kind: "wiki" | "skill"; rel: string; abs: string }[] {
  const out: { kind: "wiki" | "skill"; rel: string; abs: string }[] = []
  for (const rel of listFiles(join(side.wikiDir, "entities"), /\.md$/, links)) out.push({ kind: "wiki", rel: join("entities", rel), abs: join(side.wikiDir, "entities", rel) })
  for (const rel of listFiles(join(side.wikiDir, "log"), /\.md$/, links)) out.push({ kind: "wiki", rel: join("log", rel), abs: join(side.wikiDir, "log", rel) })
  if (existsSync(join(side.wikiDir, "orders.json"))) out.push({ kind: "wiki", rel: "orders.json", abs: join(side.wikiDir, "orders.json") })
  if (side.skillsDir) {
    const skillLinks: string[] = []
    for (const rel of listFiles(side.skillsDir, /^SKILL\.md$/, skillLinks)) if (/^learned-[^/]+\/SKILL\.md$/.test(rel)) out.push({ kind: "skill", rel, abs: join(side.skillsDir, rel) })
    links.push(...skillLinks.filter((path) => path.slice(side.skillsDir!.length + 1).startsWith("learned-")))
  }
  return out
}

export const manifestFile = (stateDir: string): string => join(stateDir, "store-migration.json")

function readManifest(stateDir: string): MigrationManifest | undefined {
  try {
    const raw = JSON.parse(readFileSync(manifestFile(stateDir), "utf8")) as MigrationManifest
    return raw && typeof raw.created === "object" && raw.created !== null ? raw : undefined
  } catch {
    return undefined
  }
}

/** Copies apex's memory from `from` to `to`. Dry run: the same report, nothing written. */
export function migrateStore(from: MigrationSide, to: MigrationSide, options: { dryRun: boolean; stateDir: string; label: string; now?: number }): MigrationReport {
  const report: MigrationReport & { copied: string[]; conflicts: string[]; skipped: string[]; identical: number } = { dryRun: options.dryRun, copied: [], identical: 0, conflicts: [], skipped: [] }
  const created: Record<string, string> = {}
  const kept: string[] = []
  const links: string[] = []
  const items = sources(from, links)
  for (const link of links) report.skipped.push(`${link}: a symbolic link, not followed`)
  for (const item of items) {
    const root = item.kind === "wiki" ? to.wikiDir : to.skillsDir
    if (!root) {
      report.skipped.push(`${item.rel}: no skills folder on the destination`)
      continue
    }
    let target = join(root, item.rel)
    let body: Buffer
    try {
      if (statSync(item.abs).size > 2 * 1024 * 1024) {
        report.skipped.push(`${item.rel}: larger than 2 MB`)
        continue
      }
      body = readFileSync(item.abs)
    } catch {
      report.skipped.push(`${item.rel}: unreadable`)
      continue
    }
    if (existsSync(target)) {
      const current = readFileSync(target)
      if (sha(current) === sha(body)) {
        report.identical++
        continue
      }
      if (item.kind === "skill") {
        report.skipped.push(`${item.rel}: a different skill with that id already exists, left as it is`)
        continue
      }
      target = target.replace(/(\.[^./]+)$/, `.from-${options.label}$1`)
      if (existsSync(target) && sha(readFileSync(target)) === sha(body)) {
        report.identical++
        continue
      }
      if (existsSync(target)) {
        report.skipped.push(`${item.rel}: conflict copy already exists`)
        continue
      }
      report.conflicts.push(item.rel)
    }
    report.copied.push(item.rel)
    if (options.dryRun) continue
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(item.abs, target)
    created[target] = sha(body)
  }
  if (!options.dryRun && Object.keys(created).length > 0) {
    // A second copy in the same direction adds to the record, so undo still covers the first one.
    const before = readManifest(options.stateDir)
    if (before && before.from === from.wikiDir && before.to === to.wikiDir) for (const [path, hash] of Object.entries(before.created)) created[path] ??= hash
    const manifest: MigrationManifest = { at: options.now ?? Date.now(), from: from.wikiDir, to: to.wikiDir, created, kept }
    mkdirSync(options.stateDir, { recursive: true })
    writeAtomic(manifestFile(options.stateDir), `${JSON.stringify(manifest, null, 2)}\n`)
  }
  return report
}

/** Removes the files the last migration created, when they are still as written. The source side is never touched. */
export function undoMigration(stateDir: string): { ok: boolean; message: string } {
  const file = manifestFile(stateDir)
  if (!existsSync(file)) return { ok: false, message: say("undoNone") }
  let manifest: MigrationManifest
  try {
    manifest = JSON.parse(readFileSync(file, "utf8")) as MigrationManifest
  } catch {
    return { ok: false, message: say("undoUnreadable") }
  }
  let removed = 0
  const edited: string[] = []
  for (const [path, hash] of Object.entries(manifest.created)) {
    if (!existsSync(path)) continue
    if (sha(readFileSync(path)) !== hash) {
      edited.push(path)
      continue
    }
    rmSync(path)
    removed++
  }
  rmSync(file)
  return { ok: true, message: say("undone", { removed, edited: edited.length > 0 ? say("undoneEdited", { n: edited.length }) : "" }) }
}

export function formatMigration(report: MigrationReport, direction: string): string {
  const head = say(report.dryRun ? "copyHeadDry" : "copyHead", { direction, dry: report.dryRun ? say("dryRun") : "", copied: report.copied.length, identical: report.identical, conflicts: report.conflicts.length, skipped: report.skipped.length })
  return [
    head,
    ...report.copied.slice(0, 30).map((f) => `- ${f}${report.conflicts.includes(f) ? say("copyConflict") : ""}`),
    ...(report.copied.length > 30 ? [say("more", { n: report.copied.length - 30 })] : []),
    ...report.skipped.slice(0, 10).map((s) => say("skippedLine", { text: phrase(PHRASES_ES, s) })),
  ].join("\n")
}

/**
 * The config with `memory.store: "opencode"` applied: the wiki directory becomes OpenCode's `memory/` folder (an explicit
 * `advisor.learn.wiki.dir` loses to the store: two places for one memory is what the store option is there to avoid).
 * Returns the config untouched for `apex`.
 */
export function applyMemoryStore<T extends { memory?: { store?: string }; advisor?: { learn?: { wiki?: { dir?: string; apply?: boolean } } } }>(
  config: T,
  store: OpencodeStore = opencodeStore(),
): { config: T; store: OpencodeStore | undefined } {
  if (config.memory?.store !== "opencode") return { config, store: undefined }
  const learn = config.advisor?.learn
  const wiki = { apply: true, ...(learn?.wiki ?? {}), dir: store.memoryDir }
  return { config: { ...config, advisor: { ...(config.advisor ?? {}), learn: { ...(learn ?? {}), wiki } } } as T, store }
}
