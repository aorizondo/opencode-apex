/**
 * Proposals tab (WORKBENCH.md W13): the pure model behind the GUI tab (gui/wb-proposals-model.ts) and the TUI copy of
 * its helpers (client/tui-wb-proposals.tsx). Diff and evidence formatting, the filters, the effective ceiling, why a
 * proposal waits, which actions a row offers, and the reply in words. No RPC, no UI. Run: bun test/wb-proposals-ui.test.ts
 */
import {
  autonomyOf,
  canApprove,
  canReject,
  canRevert,
  describeItem,
  diffRows,
  effectiveCeiling,
  evidenceLines,
  filterProposals,
  pendingReason,
  replyText,
  toItem,
  watchText,
} from "../gui/wb-proposals-model.js"
type ProposalItem = NonNullable<ReturnType<typeof toItem>>

// Minimal harness (same style as the other wb-*.test.ts scripts).
const tests: Array<[string, () => unknown]> = []
const test = (name: string, fn: () => unknown) => {
  tests.push([name, fn])
}
const expect = (actual: any) => {
  const fail = (what: string): never => {
    throw new Error(`${what}; got ${JSON.stringify(actual)}`)
  }
  return {
    toBe: (e: unknown) => (Object.is(actual, e) ? undefined : fail(`expected ${JSON.stringify(e)}`)),
    toEqual: (e: unknown) => (JSON.stringify(actual) === JSON.stringify(e) ? undefined : fail(`expected ${JSON.stringify(e)}`)),
    toContain: (e: string) => (typeof actual === "string" && actual.includes(e) ? undefined : fail(`expected text containing ${e}`)),
  }
}

const item = (over: Partial<ProposalItem> = {}): ProposalItem => ({
  id: "p1",
  kind: "route",
  mode: null,
  ceiling: "supervised",
  evidence: "route tier 2 wins\n\nn=20",
  diff: "+ haiku > gpt\n- gpt > haiku",
  status: "pending",
  watch: null,
  ...over,
})

test("toItem keeps proposals and drops anything else", () => {
  expect(toItem(null)).toBe(undefined)
  expect(toItem({ id: "x", kind: "nope", status: "pending" })).toBe(undefined)
  expect(toItem({ id: "x", kind: "memory", status: "gone" })).toBe(undefined)
  const kept = toItem({ id: "x", kind: "memory", status: "applied", mode: "unattended", ceiling: "unattended", watch: { until: 5, revertProposed: true } })
  expect(kept?.mode).toBe("unattended")
  expect(kept?.ceiling).toBe("unattended")
  expect(kept?.watch).toEqual({ until: 5, revertProposed: true })
  expect(toItem({ id: "y", kind: "route", status: "pending" })?.ceiling).toBe("supervised")
})

test("filterProposals filters by status and kind, keeping order", () => {
  const items = [item({ id: "a" }), item({ id: "b", status: "applied" }), item({ id: "c", kind: "memory" })]
  expect(filterProposals(items, { status: "all", kind: "all" }).map((i) => i.id)).toEqual(["a", "b", "c"])
  expect(filterProposals(items, { status: "pending", kind: "all" }).map((i) => i.id)).toEqual(["a", "c"])
  expect(filterProposals(items, { status: "all", kind: "memory" }).map((i) => i.id)).toEqual(["c"])
  expect(filterProposals(items, { status: "rejected", kind: "all" }).length).toBe(0)
})

test("effectiveCeiling is the lower of the proposal ceiling and autonomy; manual gives none", () => {
  expect(effectiveCeiling("unattended", "manual")).toBe(undefined)
  expect(effectiveCeiling("supervised", "unattended")).toBe("supervised")
  expect(effectiveCeiling("unattended", "supervised")).toBe("supervised")
  expect(effectiveCeiling("unattended", "unattended")).toBe("unattended")
})

test("autonomyOf reads workbench.autonomy from a settings.get reply", () => {
  const reply = { entries: [{ path: "workbench.enabled", value: true }, { path: "workbench.autonomy", value: "unattended" }] }
  expect(autonomyOf(reply)).toBe("unattended")
  expect(autonomyOf({ entries: [{ path: "workbench.autonomy", default: "supervised" }] })).toBe("supervised")
  expect(autonomyOf({ entries: [{ path: "workbench.autonomy", value: "bogus" }] })).toBe(undefined)
  expect(autonomyOf({})).toBe(undefined)
})

test("diffRows tags added and removed lines and counts the rest", () => {
  const rows = diffRows("+ a\n\n- b\nc\nd", 3)
  expect(rows.rows).toEqual([
    { text: "+ a", tone: "add" },
    { text: "- b", tone: "del" },
    { text: "c", tone: "plain" },
  ])
  expect(rows.hidden).toBe(1)
  expect(diffRows("").rows.length).toBe(0)
})

test("evidenceLines trims, drops blank lines and counts the cut", () => {
  const ev = evidenceLines("  one \n\n two\nthree", 2)
  expect(ev.lines).toEqual(["one", "two"])
  expect(ev.hidden).toBe(1)
})

test("watchText says what the watch window is doing, in both languages", () => {
  const now = Date.UTC(2026, 11, 21)
  expect(watchText("en", null, now)).toBe(undefined)
  expect(watchText("en", { until: now - 1, revertProposed: false }, now)).toContain("ended")
  expect(watchText("en", { until: now + 86400000, revertProposed: true }, now)).toContain("undoing it is suggested")
  expect(watchText("en", { until: now + 86400000, revertProposed: false }, now)).toContain("2026")
  expect(watchText("es-ES", { until: now - 1, revertProposed: false }, now)).toContain("terminó")
  expect(watchText("es", { until: now + 86400000, revertProposed: false }, now)).toContain("dic")
})

test("pendingReason explains why a pending proposal does not apply by itself", () => {
  expect(pendingReason("en", item({ kind: "userFile" }), "unattended")).toContain("Apply this one yourself")
  expect(pendingReason("en", item(), "manual")).toContain("view only")
  expect(pendingReason("en", item({ ceiling: "supervised" }), "unattended")).toContain("always waits for your approval")
  expect(pendingReason("en", item({ ceiling: "unattended" }), "unattended")).toContain("Waits for your approval")
  expect(pendingReason("en", item({ status: "applied" }), "supervised")).toBe(undefined)
  expect(pendingReason("es", item(), "manual")).toContain("solo ver")
})

test("row actions: approve only when pending, not user files, not manual; revert only when applied", () => {
  expect(canApprove(item(), "supervised")).toBe(true)
  expect(canApprove(item({ kind: "userFile" }), "supervised")).toBe(false)
  expect(canApprove(item(), "manual")).toBe(false)
  expect(canApprove(item({ status: "rejected" }), "supervised")).toBe(false)
  expect(canReject(item())).toBe(true)
  expect(canReject(item({ status: "applied" }))).toBe(false)
  expect(canRevert(item({ status: "applied" }))).toBe(true)
  expect(canRevert(item())).toBe(false)
})

test("replyText shows the server's words: error, status, or no answer", () => {
  expect(replyText("en", { error: "workbench.autonomy is manual: viewer only", code: "manual" })).toBe("workbench.autonomy is manual: viewer only")
  expect(replyText("en", { status: "applied" })).toBe("Status: applied")
  expect(replyText("es", { status: "applied" })).toBe("Estado: aplicada")
  expect(replyText("en", {})).toBe("Done.")
  expect(replyText("es", undefined)).toContain("apex no respondió")
})

test("describeItem shows configured autonomy next to the effective limit", () => {
  const d = describeItem("en", item({ ceiling: "unattended" }), "manual", Date.now())
  expect(d.autonomy).toBe("Autonomy: view only")
  expect(d.ceiling).toBe("Limit: can apply on its own · now: none (view only)")
  expect(d.pending).toContain("view only")
  expect(describeItem("en", item(), undefined, Date.now()).ceiling).toBe("Limit: needs your approval")
  expect(describeItem("en", item(), undefined, Date.now()).autonomy).toBe("Autonomy: unknown")
  expect(describeItem("es", item(), "supervised", Date.now()).title).toBe("Ruta de modelo · pendiente")
  expect(describeItem("fr-FR", item(), "supervised", Date.now()).title).toBe("Model route · pending")
})

let failed = 0
for (const [name, fn] of tests) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log(`${tests.length - failed}/${tests.length} passed`)
if (failed > 0) process.exit(1)
