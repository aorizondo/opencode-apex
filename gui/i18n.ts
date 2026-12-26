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

/** The language the person reads: Spanish for `es`, `es-ES`, `es_CU.UTF-8`…, English for everything else. */
export function localeOf(tag: string | undefined | null): Locale {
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
  const raw = (locale ?? "").trim().replace(/[._].*$/, "").replace(/@.*$/, "")
  const tag = raw === "" || raw === "C" || raw === "POSIX" ? "en" : raw
  try {
    return Intl.getCanonicalLocales(tag)[0] ?? "en"
  } catch {
    return "en"
  }
}

export function formatNumber(locale: string | undefined | null, value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(tagOf(locale), options).format(value)
}

export function formatDateTime(locale: string | undefined | null, ms: number): string {
  return new Intl.DateTimeFormat(tagOf(locale), { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms))
}

export function formatTime(locale: string | undefined | null, ms: number): string {
  return new Intl.DateTimeFormat(tagOf(locale), { timeStyle: "short" }).format(new Date(ms))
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
