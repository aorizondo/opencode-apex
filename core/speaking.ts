/**
 * How the server's texts for a person find their language (core/language.ts decides which one it is). A command, a notice or a form runs
 * inside `speakIn(locale, …)`; every catalogue of core/text reads the language of that run through `personSay`, so the functions in between
 * do not pass it along. Outside such a run (timers, logs, tools) the language is English: what a model or a log gets cannot turn Spanish.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { formatNumber, makeSay, type Locale, type Vars } from "../gui/i18n.js"

const RUN = Symbol.for("apex.speaking.v1")
/** One per process: every plugin instance loads its own copy of this module. */
function run(): AsyncLocalStorage<Locale> {
  const holder = globalThis as Record<symbol, AsyncLocalStorage<Locale> | undefined>
  return (holder[RUN] ??= new AsyncLocalStorage<Locale>())
}

/** The language of the text being written now. */
export const spoken = (): Locale => run().getStore() ?? "en"

export function speakIn<T>(locale: Locale, body: () => T): T {
  return run().run(locale, body)
}

/** The lookup of one catalogue in the language of the run. Both tables are typed with the same keys, so a missing one does not compile. */
export function personSay<K extends string>(en: Readonly<Record<K, string>>, es: Readonly<Record<K, string>>): (key: K, vars?: Vars) => string {
  const say = makeSay<K>(en, es)
  return (key, vars) => say(spoken(), key, vars)
}

/** Translates a fixed English phrase another part wrote (`table`: English → Spanish, `{x}` for any text). One it does not know comes back as it is. */
export function phrase(table: Readonly<Record<string, string>>, text: string): string {
  if (spoken() !== "es") return text
  const exact = table[text]
  if (exact !== undefined) return exact
  for (const [english, spanish] of Object.entries(table)) {
    if (!english.includes("{")) continue
    const names: string[] = []
    const pattern = english.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{(\w+)\}/g, (_whole, name: string) => (names.push(name), "([\\s\\S]*)"))
    const found = new RegExp(`^${pattern}$`).exec(text)
    if (found) return spanish.replace(/\{(\w+)\}/g, (_whole, name: string) => phrase(table, found[names.indexOf(name) + 1] ?? ""))
  }
  // A list of things said one after another: each on its own.
  for (const separator of [" · ", "; "]) if (text.includes(separator)) return text.split(separator).map((part) => phrase(table, part)).join(separator)
  return text
}

/** `key.one` or `key.other`, with `{count}` filled in. */
export function sayN<K extends string>(say: (key: K, vars?: Vars) => string, key: string, count: number, vars: Vars = {}): string {
  return say(`${key}.${count === 1 ? "one" : "other"}` as K, { ...vars, count: formatNumber(spoken(), count) })
}
