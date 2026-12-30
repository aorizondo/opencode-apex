/**
 * `advisor.actions`: which tools the advisor judges. An entry is an exact tool name, or a pattern in which `*` stands for
 * any run of characters (`browse_*`, `*_create`, `*`). Every other character is literal. An empty list means every tool.
 *
 * Pure: built once from the list (exact names in a set, patterns compiled apart); the permission path only tests.
 *
 * Run: bun test/advisor-actions.test.ts
 */

/** Tests a tool name against the list. */
export type ActionFilter = (action: string) => boolean

/** One pattern: `*` is any run of characters, everything else literal. */
function compile(pattern: string): RegExp {
  const body = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${body}$`, "s")
}

export function actionFilter(list: readonly string[] | undefined): ActionFilter {
  const entries = (list ?? []).filter((entry) => typeof entry === "string")
  if (entries.length === 0) return () => true
  const exact = new Set(entries.filter((entry) => !entry.includes("*")))
  const patterns = entries.filter((entry) => entry.includes("*")).map(compile)
  return (action) => exact.has(action) || patterns.some((pattern) => pattern.test(action))
}