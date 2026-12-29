/**
 * The language a person reads apex in, on the server (docs/LANGUAGE.md). The OpenCode server has no language of its own: the app and the
 * terminal tell this apex theirs through the `ui.language` method of the `apex` RPC (gui/language.ts, client/tui.tsx), and it is
 * remembered in `<state>/apex-language.json` for the next start.
 *
 * Which language a text takes, first match wins:
 *   1. `language` in the config of the person (`en` or `es`), for that plugin instance;
 *   2. the window or terminal that shows that session (the one used last, if several do);
 *   3. the window or terminal used last on this server (also what command descriptions follow: OpenCode keeps one list for all);
 *   4. the language remembered from the last run;
 *   5. English.
 * The words live in core/text/*-text.ts and are read with `personSay` (core/speaking.ts), built on gui/i18n.ts like those of the screens.
 * Text a model reads never comes through here: it is always English.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { localeOf, makeSay, type Locale } from "../gui/i18n.js"
import { hostHas } from "./compat.js"
import { pluginLog } from "./plugin-log.js"
import { stateDirectory } from "./server-endpoint.js"
import { speakIn } from "./speaking.js"
import { EN as COMMANDS_EN, ES as COMMANDS_ES, type CommandName } from "./text/commands-text.js"

export type { Locale }

const CLIENTS = ["desktop", "web", "tui"] as const
const MAX_INSTANCES = 256
const ID = /^[\x21-\x7e]{1,128}$/
const INSTANCE = /^[A-Za-z0-9._:-]{1,64}$/
const TAG = /^[A-Za-z0-9_.@-]{0,64}$/

export interface LanguageReport {
  readonly client: (typeof CLIENTS)[number]
  /** The window or terminal, chosen by it when it loads. */
  readonly instance: string
  /** The interface language as the host names it (`es`, `es-ES`, `es_ES.UTF-8`, `C`…). */
  readonly locale: string
  readonly sessionID?: string
  /** Last time (ms, the client's clock) the person used it. Only compared with the same client's earlier value. */
  readonly activeAt: number
}

interface Seen {
  locale: Locale
  sessionID?: string
  activeAt: number
  /** Order of use on THIS clock: a window on another machine may have another time. */
  usedAt: number
}

interface Cell {
  readonly seen: Map<string, Seen>
  /** Undefined until the file was read. */
  current?: { locale: Locale | undefined }
  readonly listeners: Set<(locale: Locale) => void>
}

const CELL = Symbol.for("apex.language.v1")
/** One per process: every project's instance of the plugin serves the same windows. */
function cell(): Cell {
  const holder = globalThis as Record<symbol, Cell | undefined>
  return (holder[CELL] ??= { seen: new Map(), listeners: new Set() })
}

export const languageFile = (): string => join(stateDirectory(), "apex-language.json")

function remembered(): Locale | undefined {
  const state = cell()
  if (!state.current) {
    let locale: Locale | undefined
    try {
      const raw = (JSON.parse(readFileSync(languageFile(), "utf8")) as { locale?: unknown }).locale
      if (raw === "en" || raw === "es") locale = raw
    } catch {
      // never told, or unreadable: English until a window says otherwise
    }
    state.current = { locale }
  }
  return state.current.locale
}

function remember(locale: Locale): void {
  try {
    const file = languageFile()
    mkdirSync(dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ version: 1, locale })}\n`, { mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    pluginLog("warn", `[apex.language] not remembered: ${String(error)}`)
  }
}

/** Checks the input of `ui.language`. Fixed errors: what came in is not repeated. */
export function parseLanguageReport(input: unknown): LanguageReport | { error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "language report must be an object" }
  const { client, instance, locale, sessionID, activeAt } = input as Record<string, unknown>
  if (!(CLIENTS as readonly unknown[]).includes(client)) return { error: "client must be desktop, web or tui" }
  if (typeof instance !== "string" || !INSTANCE.test(instance)) return { error: "invalid instance" }
  if (typeof locale !== "string" || !TAG.test(locale)) return { error: "invalid locale" }
  if (sessionID !== undefined && (typeof sessionID !== "string" || !ID.test(sessionID))) return { error: "invalid sessionID" }
  if (typeof activeAt !== "number" || !Number.isFinite(activeAt) || activeAt < 0) return { error: "invalid activeAt" }
  return { client: client as LanguageReport["client"], instance, locale, activeAt, ...(sessionID !== undefined ? { sessionID } : {}) }
}

function lastUsed(match: (seen: Seen) => boolean): Seen | undefined {
  let best: Seen | undefined
  for (const seen of cell().seen.values()) if (match(seen) && (!best || seen.usedAt >= best.usedAt)) best = seen
  return best
}

/** A window or terminal says its language. A repeated report of one nobody touched does not make it the last used. */
export function reportLanguage(report: LanguageReport, now: number = Date.now()): void {
  const state = cell()
  const before = state.seen.get(report.instance)
  const locale = localeOf(report.locale)
  const used = before === undefined ? Math.min(report.activeAt, now) : report.activeAt > before.activeAt || before.locale !== locale ? now : before.usedAt
  state.seen.set(report.instance, { locale, activeAt: report.activeAt, usedAt: used, ...(report.sessionID !== undefined ? { sessionID: report.sessionID } : {}) })
  if (state.seen.size > MAX_INSTANCES) {
    const [oldest] = [...state.seen].reduce((a, b) => (b[1].usedAt < a[1].usedAt ? b : a))
    state.seen.delete(oldest)
  }
  const next = lastUsed(() => true)!.locale
  const previous = remembered()
  if (next === previous) return
  state.current = { locale: next }
  remember(next)
  // Commands were registered in English when nothing was remembered.
  if (next === (previous ?? "en")) return
  for (const listener of [...state.listeners]) {
    try {
      listener(next)
    } catch (error) {
      pluginLog("warn", `[apex.language] a listener failed: ${String(error)}`)
    }
  }
}

const FIXED = new WeakMap<object, Locale>()

/** `language` of the config this instance loaded, or undefined. */
export const fixedLanguage = (ctx: object): Locale | undefined => FIXED.get(ctx)

/** The language for a text of `ctx`'s instance: with `sessionID`, that of whoever looks at the session. */
export function languageOf(ctx: object, sessionID?: string): Locale {
  return FIXED.get(ctx) ?? (sessionID ? lastUsed((seen) => seen.sessionID === sessionID)?.locale : undefined) ?? lastUsed(() => true)?.locale ?? remembered() ?? "en"
}

/** Runs `body` (a command, a notice, a form) in the language of whoever looks at `sessionID`: the catalogues of core/text follow it. */
export function speaking<T>(ctx: object, sessionID: string | undefined, body: () => T): T {
  return speakIn(languageOf(ctx, sessionID), body)
}

const commandSay = makeSay<CommandName>(COMMANDS_EN, COMMANDS_ES)
/** The description of a slash command. Called inside `ctx.command.transform`, which OpenCode runs again on `command.reload()`. */
export const commandText = (ctx: object, name: CommandName): string => commandSay(languageOf(ctx), name)

/** Records this instance's `language` and, when the language of the server changes, has OpenCode read the command descriptions again. */
export function registerLanguage(ctx: Plugin.Context, fixed: Locale | undefined): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (fixed) {
      FIXED.set(ctx, fixed)
      return
    }
    // Without `reload` (an older host) the descriptions change at the next load.
    if (!hostHas(ctx, "command.reload")) return
    const listener = (): void => {
      Effect.runFork(ctx.command.reload().pipe(Effect.catchCause((cause) => Effect.sync(() => pluginLog("warn", `[apex.language] commands not reloaded: ${String(cause)}`)))))
    }
    const { listeners } = cell()
    listeners.add(listener)
    yield* Effect.addFinalizer(() => Effect.sync(() => listeners.delete(listener)))
  })
}

/** Tests: forgets every report and what was read from the file. */
export function resetLanguage(): void {
  const state = cell()
  state.seen.clear()
  state.listeners.clear()
  state.current = undefined
}
