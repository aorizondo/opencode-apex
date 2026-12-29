/**
 * One place for how every apex screen picks its words (Desktop and terminal).
 *
 * Rules (docs/design/UI-REVIEW.md):
 *  - Each screen keeps its words in a `<feature>-text.ts` with an `EN` object and an `ES` object of the same keys.
 *  - `makeSay(EN, ES)` gives `say(locale, key, vars)`; `locale` is the raw interface language (`App.Locale()` in Desktop, the
 *    environment in the terminal). Spanish reads Spanish; every other language reads English.
 *  - `{name}` in a text is replaced from `vars`. Plurals use two keys, `key.one` and `key.other`, and `sayCount`.
 *  - Dates, numbers and durations go through `formatNumber`, `formatDateTime` and `formatDuration`, never through
 *    `toLocaleString()` without a locale or through a hardcoded unit.
 *  - Nothing in `gui/` or `client/` draws a literal sentence outside a catalogue (test/ui-text.test.ts).
 * This file imports nothing: Desktop loads gui/ as it is and the terminal build copies it next to its own files.
 */

export type Locale = "en" | "es"

let pinned: Locale | undefined
/** A window or terminal calls this with the `language` fixed in the config (undefined: none); it then wins over the interface language. Never on the server. Returns whether it changed. */
export function pinLocale(locale: Locale | undefined): boolean {
  const changed = pinned !== locale
  pinned = locale
  return changed
}

/** The language the person reads: Spanish for `es`, `es-ES`, `es_CU.UTF-8`…, English for everything else. */
export function localeOf(tag: string | undefined | null): Locale {
  if (pinned) return pinned
  return /^es([-_.@]|$)/i.test((tag ?? "").trim()) ? "es" : "en"
}

/** The terminal reads the language from the environment (LC_ALL, then LC_MESSAGES, then LANG), like any CLI tool. */
export function localeFromEnv(env: Record<string, string | undefined> = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}): string {
  return env.LC_ALL || env.LC_MESSAGES || env.LANG || ""
}

export type Vars = Readonly<Record<string, string | number>>

function fill(text: string, vars: Vars): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole))
}

/** Builds the lookup for one catalogue. A key missing in Spanish falls back to English (the test forbids it anyway). */
export function makeSay<K extends string>(en: Readonly<Record<K, string>>, es: Readonly<Record<K, string>>) {
  return (locale: string | undefined | null, key: K, vars: Vars = {}): string => {
    const table = localeOf(locale) === "es" ? es : en
    return fill(table[key] ?? en[key] ?? key, vars)
  }
}

/** `key.one` for 1, else `key.other`; `{count}` is filled in. */
export function sayCount<K extends string>(say: (locale: string | undefined | null, key: K, vars?: Vars) => string, locale: string | undefined | null, key: string, count: number, vars: Vars = {}): string {
  return say(locale, `${key}.${count === 1 ? "one" : "other"}` as K, { ...vars, count: formatNumber(locale, count) })
}

function tagOf(locale: string | undefined | null): string {
  if (pinned && !(locale ?? "").toLowerCase().startsWith(pinned)) return pinned
  const raw = (locale ?? "").trim().replace(/[._].*$/, "").replace(/@.*$/, "")
  const tag = raw === "" || raw === "C" || raw === "POSIX" ? "en" : raw
  try {
    return hasIntl ? (Intl.getCanonicalLocales(tag)[0] ?? "en") : tag
  } catch {
    return "en"
  }
}

/** Desktop's plugin sandbox has no `Intl` (the host answers "Unknown identifier 'Intl'"): the formatters then write the digits themselves. */
const hasIntl = typeof Intl !== "undefined"

function plainNumber(locale: string | undefined | null, value: number, maxDigits: number): string {
  const es = localeOf(locale) === "es"
  const fixed = Math.abs(value).toFixed(Math.max(0, maxDigits))
  const [whole = "0", fraction = ""] = fixed.split(".")
  // Spanish groups thousands only from five digits (1000, 10.000); English from four (1,000).
  const group = !es || whole.length > 4 ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, es ? "." : ",") : whole
  const decimals = fraction.replace(/0+$/, "")
  return `${value < 0 ? "-" : ""}${group}${decimals ? (es ? "," : ".") + decimals : ""}`
}

/** The host's own formatters (Desktop's `I18n` service): digits, separators and dates as OpenCode writes them in the interface language. */
export interface HostFormats {
  Number(value: number, format?: { maxFraction?: number }): string
  Date(ms: number, style: "time" | "monthDayYearTime"): string
}
let host: HostFormats | undefined
/** Desktop calls this once with `ctx.GetService("I18n")`; the window has no `Intl`, so the host writes numbers and dates. */
export function useHostFormats(service: HostFormats | undefined): void {
  host = service
}

export function formatNumber(locale: string | undefined | null, value: number, options?: Intl.NumberFormatOptions): string {
  if (!hasIntl && host && !pinned) return host.Number(value, { maxFraction: options?.maximumFractionDigits ?? 3 })
  if (!hasIntl) return plainNumber(locale, value, options?.maximumFractionDigits ?? 3)
  return new Intl.NumberFormat(tagOf(locale), options).format(value)
}

const pad2 = (n: number): string => String(n).padStart(2, "0")

export function formatDateTime(locale: string | undefined | null, ms: number): string {
  if (!hasIntl && host && !pinned) return host.Date(ms, "monthDayYearTime")
  if (!hasIntl) {
    const d = new Date(ms)
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  return new Intl.DateTimeFormat(tagOf(locale), { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms))
}

/** `42 s`, `3 min`, `1 h 05 min`: the units are the same in English and Spanish, the digits follow the language. */
export function formatDuration(locale: string | undefined | null, ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${formatNumber(locale, total)} s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${formatNumber(locale, minutes)} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${formatNumber(locale, hours)} h` : `${formatNumber(locale, hours)} h ${String(rest).padStart(2, "0")} min`
}

/** `641 B`, `1.2 kB`, `3 MB` with the language's decimal separator. */
export function formatBytes(locale: string | undefined | null, bytes: number): string {
  if (bytes < 1000) return `${formatNumber(locale, bytes)} B`
  if (bytes < 1_000_000) return `${formatNumber(locale, bytes / 1000, { maximumFractionDigits: 1 })} kB`
  return `${formatNumber(locale, bytes / 1_000_000, { maximumFractionDigits: 1 })} MB`
}
