/**
 * Estado del tour y aviso de bienvenida (docs/design/TOUR.md, «Aviso de bienvenida»).
 *
 * `<stateDirectory>/apex-tour.json`: última versión vista. El aviso sale una vez por
 * máquina y versión: el reclamo es un fichero creado con `wx` (atómico), así que con
 * varias instancias o servidores solo una gana y el aviso no sale duplicado.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { stateDirectory } from "./server-endpoint.js"

export interface TourState {
  /** Última versión de apex vista en esta máquina. */
  version: string
  /** Última vez que se ejecutó `/apex-tour` (ISO). */
  lastRunAt?: string
}

export type NoticeKind = "install" | "update"

export function tourStateFile(base: string = stateDirectory()): string {
  return join(base, "apex-tour.json")
}

/** Lee el estado; ausente o corrupto → undefined (cuenta como instalación nueva). */
export function readTourState(file: string = tourStateFile()): TourState | undefined {
  try {
    if (!existsSync(file)) return undefined
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TourState>
    if (typeof raw !== "object" || raw === null || typeof raw.version !== "string") return undefined
    return { version: raw.version, ...(typeof raw.lastRunAt === "string" ? { lastRunAt: raw.lastRunAt } : {}) }
  } catch {
    return undefined
  }
}

export function writeTourState(file: string, state: TourState): void {
  mkdirSync(join(file, ".."), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(tmp, file)
}

/**
 * Qué aviso toca: instalación (nunca vista), actualización (vista otra versión) o nada
 * (esta versión ya es la vista). El reclamo de `claimNotice` decide quién lo muestra.
 */
export function noticeKind(state: TourState | undefined, version: string): NoticeKind | null {
  if (!state) return "install"
  if (state.version !== version) return "update"
  return null
}

/**
 * Reclama el aviso de esta versión: crea `apex-tour-notice-<version>` con `wx`.
 * Devuelve true solo a quien lo crea; el resto (u otra instancia) no lo muestra.
 */
export function claimNotice(dir: string, version: string): boolean {
  mkdirSync(dir, { recursive: true })
  const safe = version.replace(/[^A-Za-z0-9._-]/g, "_")
  try {
    closeSync(openSync(join(dir, `apex-tour-notice-${safe}`), "wx"))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

/**
 * Sesión en la que cabe el aviso: raíz, no advisor, no runner, no sesión del propio
 * tour. `info` es lo que devuelve `session.get` (parentID, agent, metadata).
 */
export function isNoticeSession(
  info: { parentID?: string | null; agent?: string; metadata?: Record<string, unknown> } | undefined,
  excludedAgents: readonly string[] = ["apex-advisor", "apex-runner"],
): boolean {
  if (!info) return false
  if (info.parentID) return false
  if (info.agent && excludedAgents.includes(info.agent)) return false
  const meta = info.metadata ?? {}
  if (meta.apexAdvisorFor !== undefined || meta.apexTour !== undefined) return false
  return true
}

// Step names are English. The Spanish names are silent aliases: they work, but are not listed.
const STEP_ALIASES = new Map([
  ["novedades", "news"],
  ["cifras", "stats"],
])

/** Step named in `/apex-tour <step>`; "" when there is none or it is not a plain name. */
export function tourStep(requested: string): string {
  if (!/^[a-z-]{1,30}$/.test(requested)) return ""
  return STEP_ALIASES.get(requested) ?? requested
}

/** News of a version since 2.0.1, 3-5 lines each, written from CHANGELOG.md. Keep in version order. */
const VERSION_NEWS: ReadonlyArray<{ readonly version: string; readonly lines: readonly string[] }> = [
  {
    version: "2.0.1",
    lines: [
      "guard is on by default, in report mode: it records decisions and changes none (`\"modules\": { \"guard\": false }` turns it off)",
      "`/apex-guard` shows the guard report to you, in Spanish, with no model call",
      "project config can no longer switch guard, advisor or cred off: sensitive keys count only from the global file",
      "an invalid project file is dropped with a warning instead of replacing the whole config",
      "advisor and learning see your messages again on OpenCode 2.4",
    ],
  },
  {
    version: "2.1.0",
    lines: [
      "credentials are managed by apex (`apex_cred_*` tools); the credential-use MCP server is gone (docs/MIGRATION-2.1.md)",
      "automations get events from the local `apex` MCP server: `opencode.event`, `apex.event`, `credentials.changed`",
      "guard starts in enforce mode; with no rules of yours only the built-in advisor and librarian rules act",
      "Desktop: Settings → apex edits every setting; `opencode-apex.jsonc` is deprecated (docs/MIGRATION-2.1.md)",
      "`apex_subscribe` and `apex_webhook` are deprecated: use OpenCode automations, and `apex_callback_create` for incoming callbacks",
    ],
  },
  {
    version: "2.2.0",
    lines: [
      "`advisor.learn.autoApply` has levels: `\"off\"`, `\"quoted\"` (default, as before) and `\"wiki\"` (opt-in); skills are never auto-written",
      "wiki recall is on by default: matching entries arrive as one `[apex · recall]` message, at most 1200 characters a turn, nothing when no entry matches",
      "`/learn-rollback <id>` removes what one proposal wrote, even when later writes sit on the page",
      "`/learn-approve all` and `/learn-reject all` decide every staged proposal at once (approve skips flagged and skill ones)",
    ],
  },
  {
    version: "2.5.0-beta.1",
    lines: [
      "on now: the stuck-agent watcher acts, workbench, safe agent defaults, fan-out tools, idle compaction (hold), memory nudge, daily pass, plan checks and bar, live shell output, redaction at the source",
      "a repository's apex settings now ask once before they count (`projectConfig.trust`); every key you set yourself keeps its value",
      "turn one off with its key (docs/MIGRATION-2.5.md has the table and a block that restores 2.4); voice, downloads, plain-text secret mirrors and paid models stay off",
    ],
  },
]

/** The 2.0 default changes, shown once to whoever upgrades from before 2.0.0 (docs/MIGRATION-2.0.md). */
const LEGACY_2_0_LINES = [
  "plan is on: `\"modules\": { \"plan\": false }` turns it off",
  "config event subscriptions are silent notes: `\"deliverAs\": \"prompt\"` wakes the agent",
  "the daemon starts on first use, not at load",
  "the memory nudge is off; the dump before compacting is the main save path",
  "lessons go to the wiki without approval when clean: `\"advisor\": { \"learn\": { \"autoApply\": false } }` restores approval",
]

/** Compares versions (x.y.z[-pre.N]): negative when a is older than b; a pre-release is older than its final version. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = "", ...pre] = v.split("-")
    return { nums: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre: pre.join("-") }
  }
  const [x, y] = [split(a), split(b)]
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const diff = (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
    if (diff !== 0) return diff
  }
  if (x.pre === y.pre) return 0
  if (x.pre === "") return 1
  if (y.pre === "") return -1
  const px = x.pre.split("."), py = y.pre.split(".")
  for (let i = 0; i < Math.max(px.length, py.length); i++) {
    if (px[i] === py[i]) continue
    if (px[i] === undefined) return -1
    if (py[i] === undefined) return 1
    const [ln, rn] = [Number(px[i]), Number(py[i])]
    if (Number.isFinite(ln) && Number.isFinite(rn)) return ln - rn
    return px[i]! < py[i]! ? -1 : 1
  }
  return 0
}

/**
 * Texto del aviso, según sea instalación o actualización (docs/design/TOUR.md). An upgrade shows the news of every
 * version after `previous` up to `version`; with no known `previous` it shows all of them.
 * The text starts with "[apex · tour]" so the person can tell it from their own messages (core/hidden-messages.ts).
 */
export function noticeText(kind: NoticeKind, version: string, previous: string = "0.0.0"): string {
  if (kind === "install") {
    return "[apex · tour] apex is active. `/apex-tour` shows you in 3 minutes what it does in your setup."
  }
  const blocks: string[] = []
  if (compareVersions(previous, "2.0.0") < 0 && compareVersions(version, "2.0.0") >= 0) {
    blocks.push(["apex 2.0.0 changed some defaults (docs/MIGRATION-2.0.md):", ...LEGACY_2_0_LINES.map((line) => `- ${line}`)].join("\n"))
  }
  for (const entry of VERSION_NEWS) {
    if (compareVersions(previous, entry.version) < 0 && compareVersions(entry.version, version) <= 0) {
      blocks.push([`apex ${entry.version} news (CHANGELOG.md):`, ...entry.lines.map((line) => `- ${line}`)].join("\n"))
    }
  }
  if (blocks.length === 0) blocks.push(`apex ${version} is installed; the changes are in CHANGELOG.md.`)
  return `[apex · tour] ${blocks.join("\n")}\n\`/apex-tour news\` (1 min).`
}
