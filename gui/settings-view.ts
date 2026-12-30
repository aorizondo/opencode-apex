/**
 * Pure rules of the apex settings page's values: how a long value is shortened and when it gets a "View" that opens the
 * whole value below its row, which toggle a row shows, and when a read-only badge is said. Desktop loads gui/ raw, so this
 * file imports nothing. The page (gui/settings.ts) draws what these return.
 */

/** How many characters a value column shows. Longer text is shortened in the middle and gets a View. */
export const PREVIEW_CHARS = 30

/** A value cut in the middle, so its start and its end both show (a path keeps its file name). */
export function middleCut(text: string, max: number = PREVIEW_CHARS): string {
  if (text.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  const tail = Math.floor((max - 1) / 2)
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`
}

/** True when a value does not fit its column: too long, or more than one line. */
export function needsView(text: string, max: number = PREVIEW_CHARS): boolean {
  return text.length > max || text.includes("\n")
}

/** The whole value as text: a string as it is, anything else as indented JSON. */
export function wholeText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "")
}

/** One line of the whole value per entry (the view area draws each one). */
export function viewLines(text: string): string[] {
  return text.split("\n")
}

/** An empty object or an empty list: the value column says "empty" instead of "{}" or "[]". */
export function isEmptyValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length === 0
  return value !== null && typeof value === "object" && Object.keys(value).length === 0
}

/** The word of a read-only value's toggle: "view" while it is shut, "hide" while it is open. */
export type ViewToggle = "view" | "hide"
export function viewToggle(open: boolean): ViewToggle {
  return open ? "hide" : "view"
}

/**
 * What a read-only value shows under its row. The toggle is there when the value can be viewed and either does not fit
 * (`long`) or is open, so an open view can always be closed. The area under the row is drawn only while it is open.
 */
export function viewState(input: { viewable: boolean; long: boolean; open: boolean }): { link: ViewToggle | null; area: boolean } {
  return {
    link: input.viewable && (input.long || input.open) ? viewToggle(input.open) : null,
    area: input.viewable && input.open,
  }
}

/** The read-only badge of a row: shown only when some rows of the scope are writable. When every row is read-only the scope's notice says it once. */
export function readOnlyBadge(readOnly: boolean, everyRowReadOnly: boolean): boolean {
  return readOnly && !everyRowReadOnly
}

/** True when every row of a scope is read-only (and there is a row to say so about). */
export function scopeAllReadOnly(flags: readonly boolean[]): boolean {
  return flags.length > 0 && flags.every((flag) => flag)
}

/**
 * The most setting rows one search draws. Each row is a dozen nodes, and the Desktop sandbox stops a plugin that runs more
 * than 250 ms without awaiting: a letter that matches most keys must not draw them all. The rest are counted.
 */
export const SEARCH_ROW_CAP = 40

/**
 * The first `max` rows of the views, in order (a group's common keys, then its Advanced keys). `hidden` counts the rows
 * left out. The views are copies; the inputs are not changed.
 */
export function capRows<T extends { readonly common: readonly unknown[]; readonly advanced: readonly unknown[] }>(views: readonly T[], max: number): { views: T[]; hidden: number } {
  let left = max
  const out = views.map((view) => {
    const common = view.common.slice(0, left)
    left -= common.length
    const advanced = view.advanced.slice(0, left)
    left -= advanced.length
    return { ...view, common, advanced } as unknown as T
  })
  const total = views.reduce((sum, view) => sum + view.common.length + view.advanced.length, 0)
  const shown = out.reduce((sum, view) => sum + view.common.length + view.advanced.length, 0)
  return { views: out, hidden: total - shown }
}
