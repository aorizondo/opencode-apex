/**
 * `core/memory-sync.ts` — 3-way merge for memory sync (docs/design/MEMORY-SYNC.md: «Merge rules» and
 * «Incoming safety»). Pure functions: no files, no git, no lock.
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const S = await import(`${APEX}/core/memory-sync.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

// Helpers -------------------------------------------------------------------

/** Entity page with the four sections; items are given without the leading "- ". */
const page = (facts: string[], prefers: string[] = [], title = "# Ana"): string =>
  [title, "", "## facts", ...facts.map((f) => `- ${f}`), "", "## prefers", ...prefers.map((p) => `- ${p}`), "", "## avoid", "", "## links", ""].join("\n")

/** Lines of one section, without the leading "- ". */
const items = (text: string | null, section: string): string[] => {
  if (text === null) return []
  const out: string[] = []
  let inside = false
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) inside = line.slice(3).trim() === section
    else if (inside && line.startsWith("- ")) out.push(line.slice(2))
  }
  return out
}

/** Item text without its ` ⟨src:x⟩` tag. */
const bare = (line: string): string => line.replace(/ ⟨src:[a-z]+⟩$/, "")

const sortedJson = (list: string[]): string => JSON.stringify([...list].sort())

const e0 = "## 2026-12-08 10:00 · Cero\nDetalle cero"
const e1 = "## 2026-12-09 14:05 · Primera\nDetalle"
const e2 = "## 2026-12-10 09:00 · Segunda\nOtra"
const e3 = "## 2026-12-11 10:00 · Tercera"
const log = (...blocks: string[]): string => ["# Log 2026-12", ...blocks].join("\n\n") + "\n"

const order = (id: string, scope: string, extra: Record<string, string> = {}) => ({
  id,
  topic: "t",
  instruction: `do ${id}`,
  scope,
  createdAt: 1,
  ...extra,
})
const ordersText = (...list: object[]): string => JSON.stringify(list)
const orderIds = (list: Array<{ id: string }>): string[] => list.map((o) => o.id).sort()

const tree = (entries: Record<string, string>): Map<string, string> => new Map(Object.entries(entries))
const big = (n: number, prefix = "F"): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`)

// isSyncedPath ---------------------------------------------------------------

console.log("\n## isSyncedPath")

check("entities/Ana.md is synced", S.isSyncedPath("entities/Ana.md") === true)
check("log/2026-12.md is synced", S.isSyncedPath("log/2026-12.md") === true)
check("orders.json is synced", S.isSyncedPath("orders.json") === true)
check("entities/_draft.md is not synced", S.isSyncedPath("entities/_draft.md") === false)
check("entities/.hidden.md is not synced", S.isSyncedPath("entities/.hidden.md") === false)
check("log/notes.md is not synced", S.isSyncedPath("log/notes.md") === false)
check("orders.json.bak is not synced", S.isSyncedPath("orders.json.bak") === false)
check("learn/x.md is not synced", S.isSyncedPath("learn/x.md") === false)
check("nested entities path is not synced", S.isSyncedPath("entities/a/b.md") === false)
check("traversal is not synced", S.isSyncedPath("../orders.json") === false)
check("non-md entity is not synced", S.isSyncedPath("entities/Ana.txt") === false)
check("name that sanitizeName would change is not synced", S.isSyncedPath("entities/Ana García.md") === false)

// mergeEntityPage ------------------------------------------------------------

console.log("\n## mergeEntityPage")

{
  const merged = S.mergeEntityPage(page(["A"]), page(["A", "X"]), page(["A", "Y"]))
  check("add/add: both additions kept", sortedJson(items(merged, "facts")) === sortedJson(["A", "X", "Y"]), JSON.stringify(items(merged, "facts")))
}

check("add/add with null base and same content: identical", S.mergeEntityPage(null, page(["A"]), page(["A"])) === page(["A"]))

{
  const merged = S.mergeEntityPage(page(["A"]), page(["A", "X"]), page([]))
  check("add/delete: local addition kept, remote deletion applied", JSON.stringify(items(merged, "facts")) === JSON.stringify(["X"]), JSON.stringify(items(merged, "facts")))
}

check("delete/delete: page stays deleted", S.mergeEntityPage(page(["A"]), null, null) === null)

{
  const base = page(["A ⟨src:agent⟩"])
  const merged = S.mergeEntityPage(base, page(["A ⟨src:user⟩"]), page(["A ⟨src:agent⟩"]))
  check("tag-only change: local tag change kept", JSON.stringify(items(merged, "facts")) === JSON.stringify(["A ⟨src:user⟩"]), JSON.stringify(items(merged, "facts")))
}

{
  const base = page(["A ⟨src:agent⟩"])
  const merged = S.mergeEntityPage(base, page(["A ⟨src:agent⟩"]), page(["A ⟨src:user⟩"]))
  check("tag-only change: remote tag change kept", JSON.stringify(items(merged, "facts")) === JSON.stringify(["A ⟨src:user⟩"]), JSON.stringify(items(merged, "facts")))
}

{
  const merged = S.mergeEntityPage(page(["A"]), page(["A ⟨src:agent⟩"]), page(["A ⟨src:user⟩"]))
  check("tag conflict, both changed: user beats agent", JSON.stringify(items(merged, "facts")) === JSON.stringify(["A ⟨src:user⟩"]), JSON.stringify(items(merged, "facts")))
}

{
  const base = page(["A", "B", "C"])
  const consolidated = page(["ABC summary"])
  const remote = page(["A", "B", "C", "D"])
  const merged = S.mergeEntityPage(base, consolidated, remote)
  const facts = items(merged, "facts").map(bare)
  check("consolidation vs concurrent add: summary and new item kept", facts.includes("ABC summary") && facts.includes("D"), JSON.stringify(facts))
  check("consolidation vs concurrent add: consolidated items gone", !facts.includes("A") && !facts.includes("B") && !facts.includes("C"), JSON.stringify(facts))
}

{
  const base = page(["A"])
  const merged = S.mergeEntityPage(base, null, page(["A", "X"]))
  check("page delete vs remote edit: edited page kept", merged !== null && items(merged, "facts").includes("X"), String(merged))
  check("page delete vs local edit: edited page kept", S.mergeEntityPage(base, page(["A", "Y"]), null) !== null)
  check("page delete on one side, other unchanged: deleted", S.mergeEntityPage(base, null, base) === null && S.mergeEntityPage(base, base, null) === null)
}

{
  const base = page(["Old", "Keep"])
  const merged = S.mergeEntityPage(base, page(["Keep"]), page(["Old", "Keep", "New"]))
  const facts = items(merged, "facts")
  check("rollback not resurrected (entity): removed item stays removed", !facts.includes("Old"), JSON.stringify(facts))
  check("rollback (entity): remote addition still added", facts.includes("New") && facts.includes("Keep"), JSON.stringify(facts))
}

{
  const merged = S.mergeEntityPage(null, page(["A"]), page(["B"]))
  check("empty base = union (entity)", sortedJson(items(merged, "facts")) === sortedJson(["A", "B"]))
}

{
  const merged = S.mergeEntityPage(page(["A"]), "", page(["A", "X"]))
  check("empty local page is read as base, not as delete-all", merged !== null && sortedJson(items(merged, "facts")) === sortedJson(["A", "X"]), String(merged))
}

// mergeLogFile ----------------------------------------------------------------

console.log("\n## mergeLogFile")

{
  const merged = S.mergeLogFile(log(e1, e2), log(e1), log(e1, e2, e3))
  check("rollback not resurrected (log): rolled-back entry stays gone", merged !== null && !merged.includes("Segunda"), String(merged))
  check("rollback (log): remote entry still added", merged !== null && merged.includes("Tercera"))
}

{
  const merged = S.mergeLogFile("# Log 2026-12\n", log("## 2026-12-09 14:05 · Primera\nlocal body"), log("## 2026-12-09 14:05 · Primera\nremote body"))
  check("two entries, same header, different body: both kept", merged !== null && merged.includes("local body") && merged.includes("remote body"), String(merged))
}

{
  const merged = S.mergeLogFile(log(e1), log(e1, e3), log(e0, e1))
  const at = (needle: string): number => (merged ?? "").indexOf(needle)
  check("log entries sorted by header stamp", at("Cero") < at("Primera") && at("Primera") < at("Tercera") && at("Cero") >= 0, String(merged))
}

{
  const merged = S.mergeLogFile(log(e1), "", log(e1, e2))
  check("empty local log is read as base, not as delete-all", merged !== null && merged.includes("Segunda"), String(merged))
}

// mergeOrders ----------------------------------------------------------------

console.log("\n## mergeOrders")

{
  const base = ordersText(order("g1", "global"))
  const local = ordersText(order("g1", "global"), order("g2", "global"), order("s1", "session", { rootID: "r1" }))
  const remote = ordersText(order("g1", "global"), order("g3", "global"), order("p1", "project", { project: "/x" }), order("s9", "session", { rootID: "r9" }))
  const result = S.mergeOrders(base, local, remote)
  check("orders: merge succeeds", result.ok === true, JSON.stringify(result))
  check("orders: global 3-way merge, local session kept, remote session/project ignored", JSON.stringify(orderIds(result.orders)) === JSON.stringify(["g1", "g2", "g3", "s1"]), JSON.stringify(orderIds(result.orders)))
}

{
  const base = ordersText(order("g1", "global"))
  const local = ordersText(order("g1", "global"), order("g2", "global"))
  const remote = ordersText(order("g3", "global"))
  const result = S.mergeOrders(base, local, remote)
  check("orders: global deleted on remote and unchanged locally → removed", result.ok && JSON.stringify(orderIds(result.orders)) === JSON.stringify(["g2", "g3"]), JSON.stringify(result))
}

{
  const base = ordersText(order("g1", "global"))
  const broken = S.mergeOrders(base, base, "{nope")
  check("orders: invalid remote JSON refused", broken.ok === false && String(broken.reason).includes("remote"), JSON.stringify(broken))
  const notList = S.mergeOrders(base, base, "{}")
  check("orders: remote that is not a list refused", notList.ok === false && String(notList.reason).includes("not a list"), JSON.stringify(notList))
  const badLocal = S.mergeOrders(base, "{broken", base)
  check("orders: unreadable local refused", badLocal.ok === false && String(badLocal.reason).includes("local"), JSON.stringify(badLocal))
}

// mergeTree -------------------------------------------------------------------

console.log("\n## mergeTree")

{
  const L = tree({ "entities/Ana.md": page(["A"]) })
  const R = tree({ "entities/Ana.md": page(["B"]) })
  const result = S.mergeTree(new Map(), L, R)
  const merged = result.files.get("entities/Ana.md") ?? null
  check("empty base = union, no deletions", sortedJson(items(merged, "facts")) === sortedJson(["A", "B"]) && result.removed === 0, `removed=${result.removed}`)
}

{
  const T = tree({
    "entities/Ana.md": page(["A ⟨src:user⟩", "B"]),
    "log/2026-12.md": log(e1, e2),
    "orders.json": S.ordersJson([order("g1", "global")]),
  })
  const result = S.mergeTree(T, T, T)
  const same = [...T].every(([path, text]) => result.files.get(path) === text)
  check("merge(M,M,M) = M for every synced file", same && result.files.size === T.size, JSON.stringify([...result.files.keys()]))
  check("merge(M,M,M): nothing added or removed", result.added === 0 && result.removed === 0)
}

{
  const B = tree({ "entities/Ana.md": page(["A", "B"]), "log/2026-12.md": log(e1) })
  const L = tree({ "entities/Ana.md": page(["A", "X"]), "log/2026-12.md": log(e1, e3) })
  const R = tree({ "entities/Ana.md": page(["A", "Y", "B"]), "log/2026-12.md": log(e0, e1, e2) })
  const forward = S.mergeTree(B, L, R)
  const swapped = S.mergeTree(B, R, L)
  const itemSet = (result: { files: Map<string, string | null> }, path: string): string =>
    sortedJson(S.itemKeys(path, result.files.get(path) ?? null))
  check("L/R swap: same entity item set", itemSet(forward, "entities/Ana.md") === itemSet(swapped, "entities/Ana.md"))
  check("L/R swap: same log item set", itemSet(forward, "log/2026-12.md") === itemSet(swapped, "log/2026-12.md"))
}

{
  const base = tree({ "entities/Ana.md": page(["A"]) })
  const local = tree({ "entities/Ana.md": "" })
  const remote = tree({ "entities/Ana.md": page(["A", "X"]) })
  const result = S.mergeTree(base, local, remote)
  const merged = result.files.get("entities/Ana.md") ?? null
  check("empty local files: no delete-all (entity items kept)", merged !== null && sortedJson(items(merged, "facts")) === sortedJson(["A", "X"]), String(merged))
  check("empty local files: nothing removed from remote", result.removed === 0, `removed=${result.removed}`)
}

{
  const base = tree({ "orders.json": ordersText(order("g1", "global")) })
  const remote = tree({ "orders.json": ordersText(order("g1", "global"), order("g2", "global")) })
  const local = tree({ "orders.json": "{broken" })
  const result = S.mergeTree(base, local, remote)
  check("unreadable local orders.json: reported as skipped", result.skipped.length === 1 && result.skipped[0]?.path === "orders.json", JSON.stringify(result.skipped))
  check("unreadable local orders.json: remote text kept, not deleted", result.files.get("orders.json") === remote.get("orders.json"))
}

{
  const T = tree({
    "entities/Ana.md": page(["A"]),
    "orders.json": S.ordersJson([order("g1", "global"), order("s1", "session", { rootID: "r" })]),
    "learn/x.md": "ignored",
    "wiki/y.md": "ignored",
  })
  const result = S.mergeTree(T, T, T)
  check("non-synced paths are ignored", !result.files.has("learn/x.md") && !result.files.has("wiki/y.md"))
}

{
  const T = tree({ "entities/Ana.md": page(["A"]), "log/2026-12.md": log(e1) })
  const B = tree({ "entities/Ana.md": page(["A", "Z"]) })
  const L = tree({ "entities/Ana.md": page(["A", "Q"]), "log/2026-12.md": log(e1, e2) })
  const first = JSON.stringify([...S.mergeTree(B, L, T).files])
  const second = JSON.stringify([...S.mergeTree(B, L, T).files])
  check("deterministic: same inputs, same output", first === second)
}

{
  // Orders written back by mergeTree are the global-only view (session/project orders never leave the machine).
  const local = tree({ "orders.json": S.ordersJson([order("g1", "global"), order("s1", "session", { rootID: "r" })]) })
  const result = S.mergeTree(new Map(), local, new Map())
  const text = result.files.get("orders.json") ?? ""
  check("orders.json from mergeTree is global-only", orderIds(JSON.parse(text)).join() === "g1", text)
}

// deletionGuard ---------------------------------------------------------------

console.log("\n## deletionGuard")

{
  const remote = tree({ "entities/Big.md": page(big(20)) })
  const removesSix = tree({ "entities/Big.md": page(big(20).slice(6)) })
  const g = S.deletionGuard(remote, removesSix)
  check("guard: removing 30 % of items refused", g.ok === false && g.removedItems === 6 && g.totalItems === 20, JSON.stringify(g))
  check("guard: refusal reason is given", typeof g.reason === "string" && g.reason.length > 0)
  const removesFive = tree({ "entities/Big.md": page(big(20).slice(5)) })
  const at25 = S.deletionGuard(remote, removesFive)
  check("guard: exactly 25 % of items allowed", at25.ok === true && at25.removedItems === 5, JSON.stringify(at25))
}

{
  const remote = tree({
    "entities/Big.md": page(big(100)),
    "entities/P1.md": page(["x"]),
    "entities/P2.md": page(["x"]),
    "entities/P3.md": page(["x"]),
    "entities/P4.md": page(["x"]),
  })
  const fourPages = tree({ "entities/Big.md": page(big(100)) })
  const gFour = S.deletionGuard(remote, fourPages)
  check("guard: removing 4 pages refused", gFour.ok === false && gFour.removedPages === 4 && String(gFour.reason).includes("pages"), JSON.stringify(gFour))
  const threePages = tree({ "entities/Big.md": page(big(100)), "entities/P4.md": page(["x"]) })
  const gThree = S.deletionGuard(remote, threePages)
  check("guard: removing 3 pages allowed", gThree.ok === true && gThree.removedPages === 3, JSON.stringify(gThree))
}

{
  const remote = tree({ "entities/Ana.md": page(["A"]) })
  const g = S.deletionGuard(remote, new Map([["entities/Ana.md", page(["A", "B"])]]))
  check("guard: additions never refused", g.ok === true && g.removedItems === 0)
}

// checkIncoming ----------------------------------------------------------------

console.log("\n## checkIncoming")

{
  const incoming = tree({
    "entities/A.md": "a",
    "log/2026-12.md": "l",
    "learn/x.md": "x",
    "entities/Big.md": "x".repeat(S.INCOMING_MAX_BYTES + 1),
  })
  const r = S.checkIncoming(incoming)
  check("incoming: synced files accepted", r.accepted.has("entities/A.md") && r.accepted.has("log/2026-12.md"))
  check("incoming: non-synced name rejected", JSON.stringify(r.rejected.map((x: { path: string }) => x.path)) === JSON.stringify(["entities/Big.md", "learn/x.md"]), JSON.stringify(r.rejected))
  check("incoming: file over 64 KB rejected", r.rejected.some((x: { path: string; reason: string }) => x.path === "entities/Big.md" && x.reason.includes("bytes")))
}

{
  const big = "## 2026-12-01 10:00 · x\nbody\n".repeat(4000) // about 112 KB: over the entity cap, under the log cap
  const r = S.checkIncoming(tree({ "log/2026-12.md": big, "entities/Big.md": big }))
  check("incoming: a month log may exceed 64 KB", r.accepted.has("log/2026-12.md") && !r.accepted.has("entities/Big.md"))
  check("incoming: a month log over 2 MB is rejected", S.checkIncoming(tree({ "log/2026-12.md": "x".repeat(S.LOG_MAX_BYTES + 1) })).rejected.length === 1)
}

{
  const many = new Map<string, string>()
  for (let i = 0; i < S.INCOMING_MAX_FILES + 1; i++) many.set(`entities/E${i}.md`, "x")
  const r = S.checkIncoming(many)
  check("incoming: file count capped at 2000", r.accepted.size === S.INCOMING_MAX_FILES && r.rejected.length === 1, `accepted=${r.accepted.size} rejected=${r.rejected.length}`)
}

// Item counting -----------------------------------------------------------------

console.log("\n## item counting")

{
  const T = tree({
    "entities/Ana.md": page(["A", "B"]),
    "log/2026-12.md": log(e1, e2),
    "orders.json": S.ordersJson([order("g1", "global"), order("s1", "session", { rootID: "r" })]),
    "learn/x.md": "ignored",
  })
  check("countItems: entity items + log entries + global orders only", S.countItems(T) === 5, String(S.countItems(T)))
}

check("itemKeys: null and blank text have no items", S.itemKeys("entities/A.md", null).length === 0 && S.itemKeys("log/2026-12.md", "  \n").length === 0)
check("itemKeys: entity items are per section", S.itemKeys("entities/Ana.md", page(["A"], ["A"])).length === 2)
check("itemKeys: log items are entry blocks", S.itemKeys("log/2026-12.md", log(e1, e2)).length === 2)

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
