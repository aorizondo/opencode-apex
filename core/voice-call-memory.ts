/**
 * What apex remembers for the call's butler (2.4.30). No second memory: it reads the same wiki the recall of normal sessions
 * reads (core/wiki-recall.ts), the same standing orders (core/memory-orders.ts) and filters entries the same way
 * (`preparedBy`: scanner, no directives, no external links, no secrets), then the redaction engine. Lexical, no model, no daemon: a few
 * milliseconds. At the start (`query` empty): the person's standing orders, their preferences, and what is known about the
 * project of the session the call came from. Later: a search. The butler is told it is data (core/voice/butler.ts).
 */

import { basename } from "node:path"
import { ordersFor, ordersText } from "./memory-orders.js"
import { preparedBy } from "./wiki-recall-hook.js"
import { loadRecallIndex, rankEntries, renderEntryLine, type RecallExtra, type WikiEntry } from "./wiki-recall.js"
import type { CallMemoryInput } from "./voice-call-hooks.js"

export const CALL_MEMORY_MAX = 2000
/** A search later in the call may bring back a little less. */
const SEARCH_MAX = 1200

const clip = (text: string, max: number): string => {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const end = cut.lastIndexOf("\n")
  return end > max / 2 ? cut.slice(0, end) : cut
}

export function callMemoryText(
  wikiDir: string,
  input: CallMemoryInput & { readonly project?: string },
  redact: (text: string) => string | undefined,
  extra?: RecallExtra,
  now: number = Date.now(),
): string {
  // Same rule as the recall of sessions: no redaction engine, nothing leaves for a model.
  if (redact("") === undefined) return ""
  const index = loadRecallIndex(wikiDir, extra)
  const prepare = preparedBy(redact)
  const lines = (entries: readonly WikiEntry[], max: number): string[] =>
    entries.map((entry) => prepare(entry)).filter((entry): entry is WikiEntry => entry !== undefined).map((entry) => renderEntryLine(entry, max))
  if (input.query.trim() !== "") return redact(clip(lines(rankEntries(index, input.query, now, 5).map((r) => r.entry), 240).join("\n"), SEARCH_MAX)) ?? ""

  const project = input.project || input.directory
  const orders = ordersText(ordersFor(wikiDir, { rootID: input.sessionID, ...(project ? { project } : {}) }))
  const prefers = lines(index.entries.filter((e) => e.kind === "prefers" && e.superseded === undefined).sort((a, b) => b.at - a.at).slice(0, 6), 160)
  const known = new Set(prefers)
  const about = lines(rankEntries(index, `${input.title} ${basename(input.directory)} ${input.directory.split("/").slice(-3).join(" ")}`, now, 6).map((r) => r.entry).filter((e) => e.kind !== "prefers"), 200).filter((l) => !known.has(l)).slice(0, 4)
  const parts = [
    orders === "" ? "" : `Standing orders of the person:\n${orders}`,
    prefers.length === 0 ? "" : `Preferences:\n${prefers.join("\n")}`,
    about.length === 0 ? "" : `Known about this project:\n${about.join("\n")}`,
  ].filter(Boolean)
  return parts.length === 0 ? "" : (redact(clip(parts.join("\n"), CALL_MEMORY_MAX)) ?? "")
}
