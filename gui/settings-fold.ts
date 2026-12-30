/**
 * Fold state of the apex settings page: which top-level sections are open, and what a search does to them. Pure: the
 * page keeps the two sets in the Store (gui/settings.ts) and test/settings-fold.test.ts reads these functions. Desktop
 * loads gui/ raw, so this file imports nothing.
 *
 * Overview and Autonomy start open, so a folded one is listed in `closed`. A group starts folded and an unfolded one is
 * listed in `open`; a group's "Advanced" part is `adv:<group>` in `open`. A search draws every section with a match, and
 * every Advanced part, open without touching the two sets: clearing the search brings back the fold state the person left.
 */

/** Sections that start open. */
export const OPEN_BY_DEFAULT: ReadonlySet<string> = new Set(["overview", "autonomy"])

export interface FoldState {
  readonly open: ReadonlySet<string>
  readonly closed: ReadonlySet<string>
}

/** The id of a group's "Advanced" part. */
export const advancedId = (group: string): string => `adv:${group}`

/** A search is on when its text holds a word. */
export const isSearching = (query: string): boolean => query.trim() !== ""

/** True when a section, or a group's Advanced part, is drawn open. A search draws everything open; `forced` is for other reasons (only changed). */
export function isOpen(id: string, fold: FoldState, forced: boolean): boolean {
  if (forced) return true
  if (OPEN_BY_DEFAULT.has(id)) return !fold.closed.has(id)
  return fold.open.has(id)
}

/** The fold state after a header is pressed: a section that starts open is folded through `closed`, any other through `open`. */
export function flipFold(id: string, fold: FoldState): FoldState {
  if (OPEN_BY_DEFAULT.has(id)) return { open: fold.open, closed: flipped(fold.closed, id) }
  return { open: flipped(fold.open, id), closed: fold.closed }
}

function flipped(set: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(set)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

/** A stored list of ids ("a,b,c") and back. */
export const parseIds = (text: string): Set<string> => new Set(text.split(",").filter((id) => id !== ""))
export const joinIds = (set: ReadonlySet<string>): string => [...set].join(",")

/** The corner radius of a fold header (a card's header and a part's header alike). */
export const HEADER_RADIUS = 10

/**
 * The press target of a fold header. It depends on the search only, never on whether the header is a card or an Advanced
 * part: both are the whole row, with the same focus and hover look, so a click on any part of the row works the same.
 */
export function headerPress(input: { searching: boolean }): { pressable: boolean; focusable: boolean; role: "button"; hover: "surface-hover"; radius: number } {
  return { pressable: !input.searching, focusable: !input.searching, role: "button", hover: "surface-hover", radius: HEADER_RADIUS }
}

/**
 * Where a card's description is drawn: folded, under the title in the header (one line); open, as the first line of the body.
 * Never both: the header keeps the same height either way, with its title centred.
 */
export function describedIn(shown: boolean): "header" | "body" {
  return shown ? "body" : "header"
}

/** The word for a count: `one` for exactly one, `many` for every other number (0 and 2 and up). */
export function countWord<K extends string>(n: number, one: K, many: K): K {
  return n === 1 ? one : many
}

/** How many settings the groups keep after a filter: their common and Advanced keys together. */
export function matchCount(views: readonly { readonly common: readonly unknown[]; readonly advanced: readonly unknown[] }[]): number {
  return views.reduce((total, view) => total + view.common.length + view.advanced.length, 0)
}