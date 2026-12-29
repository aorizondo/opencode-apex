/**
 * What a memory move does with one file (2.4.42). Pure: texts in, a decision out; core/memory-move.ts reads and writes.
 *
 * `live` is the file where the memory is now, `original` the one the destination had before the move, `base` what both come from (known
 * when the destination is a folder memory left before). With a base the live side decides: it is what the person has been using.
 * The other side is a backup, so what is missing there means nothing, but what somebody added there is kept.
 */

import { createHash } from "node:crypto"
import { itemKeys, mergeEntityPage, mergeLogFile } from "./memory-sync.js"

export interface Base {
  readonly sha: string
  readonly text?: string
}

export interface MoveInput {
  readonly kind: "wiki" | "skill"
  readonly rel: string
  readonly live: Buffer | null
  readonly original: Buffer | null
  readonly base: Base | undefined
  /** The index page apex generates: it can be replaced. */
  readonly generatedIndex: string
}

export interface Verdict {
  readonly outcome: "copied" | "identical" | "updated" | "removed" | "merged" | "contained" | "conflict" | "untouched"
  /** What the destination must hold (null: no file). */
  readonly result: Buffer | null
  /** The original is replaced or deleted: keep a copy in `.history/`. */
  readonly keepOriginal?: boolean
  /** A version that is not in the result: it goes to `.conflicts/`. `live`: it is the live one. */
  readonly aside?: { readonly data: Buffer; readonly live: boolean }
}

const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex")
const isPage = (rel: string): boolean => /^(?:entities|log)\/[^/]+\.md$/.test(rel) && rel !== "entities/_index.md"

/** Files that can be merged item by item: entity pages, log months and the standing orders. */
export const isMergeable = (rel: string): boolean => isPage(rel) || rel === "orders.json"

type Order = Record<string, unknown> & { id: string }

/** The orders of `orders.json`, or undefined when it is not a list of orders. */
export function ordersOf(text: string): Order[] | undefined {
  try {
    const raw = JSON.parse(text) as unknown
    return Array.isArray(raw) && raw.every((o) => typeof (o as Order | null)?.id === "string") ? (raw as Order[]) : undefined
  } catch {
    return undefined
  }
}
const sameOrder = (a: Order | undefined, b: Order | undefined): boolean =>
  a !== undefined && b !== undefined && JSON.stringify(Object.entries(a).sort(([x], [y]) => (x < y ? -1 : 1))) === JSON.stringify(Object.entries(b).sort(([x], [y]) => (x < y ? -1 : 1)))

/** Lines before the first section, without the title. */
function preamble(text: string): string[] {
  const out: string[] = []
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("## ")) break
    const line = raw.trim()
    if (line !== "" && !line.startsWith("# ")) out.push(line)
  }
  return out
}

/** The pieces of a page: an entry with its date, title and text (log), a line with its section (entity), a line of the preamble. */
const pieces = (rel: string, text: string): Set<string> => new Set([...itemKeys(rel, text), ...preamble(text).map((l) => `\u0001${l}`)])
const inside = (small: ReadonlySet<string>, big: ReadonlySet<string>): boolean => [...small].every((k) => big.has(k))

/** Is everything of `src` in `dst`? Whole log entries, lines in their section, orders by id. */
export function holdsAll(rel: string, dst: string, src: string): boolean {
  if (rel === "orders.json") {
    const have = new Set((ordersOf(dst) ?? []).map((o) => o.id))
    return (ordersOf(src) ?? []).every((o) => have.has(o.id))
  }
  return isPage(rel) ? inside(pieces(rel, src), pieces(rel, dst)) : dst === src
}

const mergePage = (rel: string, base: string | null, local: string, remote: string): string | null =>
  rel.startsWith("log/") ? mergeLogFile(base, local, remote) : mergeEntityPage(base, local, remote)

const text = (data: Buffer): string => data.toString("utf8")
const json = (orders: readonly Order[]): Buffer => Buffer.from(`${JSON.stringify(orders, null, 2)}\n`)

export function decide(input: MoveInput): Verdict {
  const { live, original, base, rel } = input
  if (live === null) {
    if (original === null || !base) return { outcome: "untouched", result: original }
    // Deleted while the memory lived elsewhere. If the backup was edited since, the edit is kept apart: nothing lost, nothing back to life.
    if (sha(original) === base.sha) return { outcome: "removed", result: null, keepOriginal: true }
    return { outcome: "conflict", result: null, aside: { data: original, live: false } }
  }
  if (original === null) return { outcome: "copied", result: live }
  if (live.equals(original)) return { outcome: "identical", result: live }
  if (base && sha(original) === base.sha) return { outcome: "updated", result: live, keepOriginal: true }
  if (base?.text !== undefined) return withBase(rel, base.text, live, original)
  if (base && input.kind === "wiki" && !isMergeable(rel)) return { outcome: "conflict", result: live, aside: { data: original, live: false } }
  if (base && input.kind === "skill") return { outcome: "conflict", result: live, aside: { data: original, live: false } }
  return withoutBase(input, live, original)
}

/** Both changed since the base. The live side is whole in the result; what was added to the other is added. */
function withBase(rel: string, base: string, live: Buffer, original: Buffer): Verdict {
  const apart: Verdict = { outcome: "conflict", result: live, aside: { data: original, live: false } }
  if (rel === "orders.json") {
    const b = ordersOf(base)
    const l = ordersOf(text(live))
    const o = ordersOf(text(original))
    if (!b || !l || !o) return apart
    const find = (list: readonly Order[], id: string): Order | undefined => list.find((x) => x.id === id)
    let clash = false
    const merged = l.map((order) => {
      const theirs = find(o, order.id)
      const was = find(b, order.id)
      if (!theirs || sameOrder(theirs, order) || sameOrder(theirs, was)) return order
      if (sameOrder(order, was)) return theirs
      clash = true
      return order
    })
    for (const theirs of o) {
      if (find(l, theirs.id)) continue
      const was = find(b, theirs.id)
      if (!was) merged.push(theirs)
      else if (!sameOrder(theirs, was)) clash = true // revoked here, edited there
    }
    const result = JSON.stringify(merged) === JSON.stringify(l) ? live : json(merged)
    if (clash) return { ...apart, result }
    return result === live ? { outcome: "updated", result, keepOriginal: true } : { outcome: "merged", result, keepOriginal: true }
  }
  if (text(live).trim() === "") return apart
  // What the backup lacks is not a deletion: it is read together with the base.
  const other = mergePage(rel, null, text(original), base)
  const merged = other === null ? null : mergePage(rel, base, text(live), other)
  if (merged === null) return apart
  const B = pieces(rel, base)
  const L = pieces(rel, text(live))
  const M = pieces(rel, merged)
  const added = new Set([...pieces(rel, text(original))].filter((k) => !B.has(k)))
  if (!inside(L, M) || !inside(added, M) || !inside(M, new Set([...L, ...added]))) return apart
  return inside(M, L) ? { outcome: "updated", result: live, keepOriginal: true } : { outcome: "merged", result: Buffer.from(merged), keepOriginal: true }
}

/** Nothing says which side is newer: both stay, and what cannot be joined is kept as the destination has it, the other apart. */
function withoutBase(input: MoveInput, live: Buffer, original: Buffer): Verdict {
  const { rel } = input
  const apart: Verdict = { outcome: "conflict", result: original, aside: { data: live, live: true } }
  if (input.kind === "skill") return apart
  if (isPage(rel)) {
    if (holdsAll(rel, text(original), text(live))) return { outcome: "contained", result: original }
    const merged = mergePage(rel, null, text(original), text(live))
    if (merged === null || !holdsAll(rel, merged, text(live)) || !holdsAll(rel, merged, text(original))) return apart
    return { outcome: "merged", result: Buffer.from(merged), keepOriginal: true }
  }
  if (rel === "orders.json") {
    const o = ordersOf(text(original))
    const l = ordersOf(text(live))
    if (!o || !l) return apart
    const extra = l.filter((x) => !o.some((y) => y.id === x.id))
    const result = extra.length === 0 ? original : json([...o, ...extra])
    if (l.some((x) => o.some((y) => y.id === x.id && !sameOrder(x, y)))) return { ...apart, result, keepOriginal: result !== original }
    return result === original ? { outcome: "contained", result } : { outcome: "merged", result, keepOriginal: true }
  }
  if (rel === "entities/_index.md" && text(original) === input.generatedIndex) return { outcome: "merged", result: live }
  return apart
}
