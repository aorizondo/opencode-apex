/**
 * `advisor.actions`: which tools the advisor judges. An entry is an exact tool name, or a pattern in which `*` stands for
 * any run of characters (`browse_*`, `*_create`, `*`). Every other character is literal. An empty list means every tool.
 *
 * Pure: built once from the list (exact names in a set, patterns split apart); the permission path only tests. Matching is
 * linear: the first and last pieces are anchored, the middle ones found in order with `indexOf`, so no pattern backtracks.
 *
 * Run: bun test/advisor-actions.test.ts
 */

/** Tests a tool name against the list. */
export type ActionFilter = (action: string) => boolean

/** One pattern as its literal pieces between stars (repeated stars collapsed). */
function compile(pattern: string): (value: string) => boolean {
  const pieces = pattern.replace(/\*+/g, "*").split("*")
  const first = pieces[0] ?? ""
  const last = pieces[pieces.length - 1] ?? ""
  const middle = pieces.slice(1, -1)
  return (value) => {
    if (value.length < first.length + last.length) return false
    if (!value.startsWith(first) || !value.endsWith(last)) return false
    let at = first.length
    const end = value.length - last.length
    for (const piece of middle) {
      if (piece.length === 0) continue
      const found = value.indexOf(piece, at)
      if (found < 0 || found + piece.length > end) return false
      at = found + piece.length
    }
    return true
  }
}

export function actionFilter(list: readonly string[] | undefined): ActionFilter {
  const entries = (list ?? []).filter((entry) => typeof entry === "string")
  if (entries.length === 0) return () => true
  const exact = new Set(entries.filter((entry) => !entry.includes("*")))
  const patterns = entries.filter((entry) => entry.includes("*")).map(compile)
  return (action) => exact.has(action) || patterns.some((matches) => matches(action))
}