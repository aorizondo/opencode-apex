/**
 * Proposals engine (WORKBENCH D10, W12): ceilings, daily cap, snapshot and revert, `manual`, watch window.
 * Fakes only: a temp directory holds the store, adapters are in-memory. Run: bun test/wb-proposals.test.ts
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyProposal, autoApply, produceRoutes, revertProposal, watchTick, type ApplyDeps, type ProposalAdapter, type RouteInput } from "../core/proposal-apply.js"
import { applyDecision, effectiveCeiling, kindCeiling, newProposal, readProposals, saveProposal, type Autonomy, type Proposal } from "../core/proposals.js"
import { proposalsHandlers } from "../core/wb-proposals-rpc.js"
import type { Done } from "../core/metrics-stats.js"

// Minimal harness (same style as the other wb-*.test.ts scripts): run with `bun test/wb-proposals.test.ts`.
const root = mkdtempSync(join(tmpdir(), "wb-proposals-"))
const tests: Array<[string, () => unknown]> = []
let setup: () => void = () => undefined
const test = (name: string, fn: () => unknown) => {
  tests.push([name, fn])
}
const beforeEach = (fn: () => void) => {
  setup = fn
}
const subset = (actual: any, expected: unknown): boolean =>
  typeof expected === "object" && expected !== null ? Object.entries(expected).every(([k, v]) => subset(actual?.[k], v)) : Object.is(actual, expected)
const expect = (actual: any) => {
  const fail = (what: string): never => {
    throw new Error(`${what}; got ${JSON.stringify(actual)}`)
  }
  return {
    toBe: (e: unknown) => (Object.is(actual, e) ? undefined : fail(`expected toBe ${JSON.stringify(e)}`)),
    toEqual: (e: unknown) => (JSON.stringify(actual) === JSON.stringify(e) ? undefined : fail(`expected toEqual ${JSON.stringify(e)}`)),
    toMatchObject: (e: unknown) => (subset(actual, e) ? undefined : fail(`expected toMatchObject ${JSON.stringify(e)}`)),
    toHaveLength: (n: number) => (actual?.length === n ? undefined : fail(`expected length ${n}`)),
  }
}

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 21, 12)

let dirCount = 0
let autonomy: Autonomy
let cap: number
let now: number
let notes: string[]
let versions: Map<string, number>
let routeOrder: Map<string, string[] | undefined>

/** Memory fake: supersede bumps the version, restore puts it back. */
const memory: ProposalAdapter = {
  async snapshot(p) {
    const id = String(p.payload.id)
    return { id, version: versions.get(id) ?? 1 }
  },
  async apply(p) {
    const id = String(p.payload.id)
    versions.set(id, (versions.get(id) ?? 1) + 1)
  },
  async restore(_p, snap) {
    const { id, version } = snap as { id: string; version: number }
    versions.set(id, version)
  },
}

const route: ProposalAdapter = {
  async snapshot(p) {
    const tier = String(p.payload.tier)
    return { tier, previous: routeOrder.get(tier) ?? null }
  },
  async apply(p) {
    routeOrder.set(String(p.payload.tier), [...(p.payload.order as string[])])
  },
  async restore(_p, snap) {
    const { tier, previous } = snap as { tier: string; previous: string[] | null }
    routeOrder.set(tier, previous ?? undefined)
  },
}

function deps(): ApplyDeps {
  return {
    dir: join(root, `store-${dirCount}`),
    autonomy: () => autonomy,
    cap: () => cap,
    watchDays: () => 7,
    adapters: { memory, route },
    emit: () => undefined,
    note: async (text) => {
      notes.push(text)
    },
    now: () => now,
  }
}

const memoryProposal = (id: string, at = now): Proposal =>
  newProposal({ kind: "memory", evidence: `supersede ${id}`, diff: `supersede ${id}`, payload: { id }, ceiling: kindCeiling("memory"), now: at })

beforeEach(() => {
  dirCount++
  autonomy = "unattended"
  cap = 3
  now = NOW
  notes = []
  versions = new Map()
  routeOrder = new Map([["fast", ["a/x#low", "b/y#low"]]])
})

test("ceilings: memory unattended; route and prompt only with canary and n >= 15; user files supervised", () => {
  expect(kindCeiling("memory")).toBe("unattended")
  expect(kindCeiling("route", { canary: false, n: 40 })).toBe("supervised")
  expect(kindCeiling("route", { canary: true, n: 14 })).toBe("supervised")
  expect(kindCeiling("route", { canary: true, n: 15 })).toBe("unattended")
  expect(kindCeiling("prompt", { canary: false, n: 99 })).toBe("supervised")
  expect(kindCeiling("userFile", { canary: true, n: 99 })).toBe("supervised")
  expect(kindCeiling("maintenance", { canary: true, n: 99 })).toBe("supervised")
})

test("a ceiling is never exceeded: a supervised proposal is never applied unattended, even when autonomy is unattended", async () => {
  const d = deps()
  const userFile = newProposal({ kind: "userFile", evidence: "AGENTS.md line", diff: "+1", payload: {}, ceiling: "supervised", now })
  saveProposal(d.dir, userFile)
  expect(effectiveCeiling(userFile, "unattended")).toBe("supervised")
  expect(applyDecision(userFile, "auto", { autonomy: "unattended", cap: 3, all: [userFile], now })).toMatchObject({ ok: false, code: "ceiling" })
  expect(await autoApply(d)).toEqual([])
  expect(readProposals(d.dir)[0]?.status).toBe("pending")

  // Supervised autonomy caps even an unattended-ceiling proposal at supervised: the engine never applies it.
  autonomy = "supervised"
  const mem = memoryProposal("m1")
  saveProposal(d.dir, mem)
  expect(effectiveCeiling(mem, "supervised")).toBe("supervised")
  expect(await autoApply(d)).toEqual([])
  // The person can still approve it, and the applied mode is supervised.
  const result = await applyProposal(mem.id, "person", d)
  expect(result.ok && result.proposal.mode).toBe("supervised")
})

test("the daily cap holds: unattended applies stop at the cap and resume the next UTC day", async () => {
  cap = 2
  const d = deps()
  for (const id of ["m1", "m2", "m3"]) saveProposal(d.dir, memoryProposal(id))
  expect(await autoApply(d)).toHaveLength(2)
  const left = readProposals(d.dir).filter((p) => p.status === "pending")
  expect(left.map((p) => p.payload.id)).toEqual(["m3"])
  expect(applyDecision(left[0]!, "auto", { autonomy: "unattended", cap, all: readProposals(d.dir), now })).toMatchObject({ ok: false, code: "daily-cap" })
  // The cap is per UTC day: the next day has room again.
  now = NOW + DAY
  expect(await autoApply(d)).toEqual([left[0]!.id])
  // Every unattended apply posts a quiet note.
  expect(notes).toHaveLength(3)
})

test("revert restores the snapshot", async () => {
  const d = deps()
  const mem = memoryProposal("m9")
  saveProposal(d.dir, mem)
  const applied = await applyProposal(mem.id, "person", d)
  expect(applied.ok).toBe(true)
  expect(versions.get("m9")).toBe(2)
  const reverted = await revertProposal(mem.id, d)
  expect(reverted.ok && reverted.proposal.status).toBe("reverted")
  expect(versions.get("m9")).toBe(1)

  const order = newProposal({
    kind: "route",
    evidence: "fast",
    diff: "fast: b/y#low > a/x#low",
    payload: { tier: "fast", order: ["b/y#low", "a/x#low"], bar: 0.4 },
    ceiling: "supervised",
    now,
  })
  saveProposal(d.dir, order)
  expect((await applyProposal(order.id, "person", d)).ok).toBe(true)
  expect(routeOrder.get("fast")).toEqual(["b/y#low", "a/x#low"])
  await revertProposal(order.id, d)
  expect(routeOrder.get("fast")).toEqual(["a/x#low", "b/y#low"])
})

test("manual applies nothing: no person approval, no engine pass, no revert", async () => {
  autonomy = "manual"
  const d = deps()
  const mem = memoryProposal("m5")
  saveProposal(d.dir, mem)
  expect(await autoApply(d)).toEqual([])
  const approved = await applyProposal(mem.id, "person", d)
  expect(approved).toMatchObject({ ok: false, code: "manual" })
  expect(versions.has("m5")).toBe(false)
  expect(readProposals(d.dir)[0]?.status).toBe("pending")
  const rpc = proposalsHandlers({ dir: () => d.dir, autonomy: () => "manual", adapters: { memory } })
  expect(await rpc["proposals.decide"]!({ id: mem.id, decision: "approve" })).toMatchObject({ code: "manual" })
})

test("manual produces and watches but never applies or reverts by itself; the person may revert", async () => {
  const d = deps()
  // The producer runs under manual: a pending route proposal, nothing applied.
  autonomy = "manual"
  expect(await produceRoutes(d, routeInput)).toHaveLength(1)
  const pending = readProposals(d.dir)[0]!
  expect(pending.status).toBe("pending")
  expect(routeOrder.get("fast")).toEqual(["a/x#low", "b/y#low"])

  // An applied unattended route (applied while unattended), then the autonomy is manual and the member regresses.
  autonomy = "unattended"
  const applied = newProposal({
    kind: "route",
    evidence: "fast: b/y first",
    diff: "x",
    payload: { tier: "fast", order: ["b/y#low", "a/x#low"], bar: 0.4 },
    ceiling: "unattended",
    now,
  })
  saveProposal(d.dir, applied)
  expect(await autoApply(d)).toEqual([applied.id])
  notes = []
  autonomy = "manual"
  expect(await watchTick(d, () => ({ hi: 0.3, n: 20 }))).toEqual([applied.id])
  const marked = readProposals(d.dir).find((p) => p.id === applied.id)!
  expect(marked.status).toBe("applied")
  expect(marked.revertProposed).toBe(true)
  expect(routeOrder.get("fast")).toEqual(["b/y#low", "a/x#low"])
  expect(notes).toEqual([])

  // Under manual the engine applies nothing on its own, but the person may revert.
  expect(await autoApply(d)).toEqual([])
  const reverted = await revertProposal(applied.id, d)
  expect(reverted).toMatchObject({ ok: true, proposal: { status: "reverted" } })
  expect(routeOrder.get("fast")).toEqual(["a/x#low", "b/y#low"])
})

test("watch: an unattended route that regresses reverts itself; a supervised one proposes a revert", async () => {
  // The challenger beat the displaced member (bar 0.4) with n = 20; canary-backed, so the ceiling is unattended.
  const d = deps()
  const unattended = newProposal({
    kind: "route",
    evidence: "fast: b/y first",
    diff: "x",
    payload: { tier: "fast", order: ["b/y#low", "a/x#low"], bar: 0.4 },
    ceiling: "unattended",
    now,
  })
  saveProposal(d.dir, unattended)
  expect(await autoApply(d)).toEqual([unattended.id])
  expect(routeOrder.get("fast")).toEqual(["b/y#low", "a/x#low"])

  // Regression: n = 20 and the interval tops out at 0.3, below the bar 0.4.
  const flagged = await watchTick(d, () => ({ hi: 0.3, n: 20 }))
  expect(flagged).toEqual([unattended.id])
  const after = readProposals(d.dir).find((p) => p.id === unattended.id)!
  expect(after.status).toBe("reverted")
  expect(routeOrder.get("fast")).toEqual(["a/x#low", "b/y#low"])
  expect(notes.some((n) => n.includes("regression"))).toBe(true)

  // Supervised: the person approved; a regression proposes the revert and changes nothing.
  const supervised = newProposal({
    kind: "route",
    evidence: "fast: b/y first",
    diff: "x",
    payload: { tier: "fast", order: ["b/y#low", "a/x#low"], bar: 0.4 },
    ceiling: "supervised",
    now,
  })
  saveProposal(d.dir, supervised)
  expect((await applyProposal(supervised.id, "person", d)).ok).toBe(true)
  await watchTick(d, () => ({ hi: 0.3, n: 20 }))
  const kept = readProposals(d.dir).find((p) => p.id === supervised.id)!
  expect(kept.status).toBe("applied")
  expect(kept.revertProposed).toBe(true)
  expect(routeOrder.get("fast")).toEqual(["b/y#low", "a/x#low"])
})

test("rpc list filters and keeps the envelope fields", async () => {
  const d = deps()
  saveProposal(d.dir, memoryProposal("list-1"))
  const rpc = proposalsHandlers({ dir: () => d.dir, autonomy: () => "supervised", adapters: { memory } })
  const listed = (await rpc["proposals.list"]!({ status: "pending" })) as { items: Array<Record<string, unknown>> }
  expect(listed.items).toHaveLength(1)
  expect(Object.keys(listed.items[0]!).sort()).toEqual(["ceiling", "diff", "evidence", "id", "kind", "mode", "status", "watch"].sort())
  expect(await rpc["proposals.list"]!({ kind: "route" })).toEqual({ items: [] })
})

test("reject racing an auto-apply that is mid-write: the reject waits for the lock and answers not-pending", async () => {
  // The memory write is held open, so the reject arrives while the apply is in flight.
  let open!: () => void
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  let started = false
  const held: ProposalAdapter = {
    ...memory,
    async apply(p) {
      started = true
      await gate
      await memory.apply(p)
    },
  }
  const d = { ...deps(), adapters: { memory: held } }
  const mem = memoryProposal("race-mid")
  saveProposal(d.dir, mem)
  const rpc = proposalsHandlers({ dir: () => d.dir, autonomy: () => "unattended", adapters: { memory: held } })
  const auto = autoApply(d)
  while (!started) await new Promise((resolve) => setTimeout(resolve, 0))
  const rejecting = rpc["proposals.decide"]!({ id: mem.id, decision: "reject" })
  open()
  const [applied, rejected] = await Promise.all([auto, rejecting])
  expect(applied).toEqual([mem.id])
  expect(rejected).toMatchObject({ code: "not-pending" })
  expect(readProposals(d.dir)[0]?.status).toBe("applied")
  expect(versions.get("race-mid")).toBe(2)
  expect(await rpc["proposals.revert"]!({ id: mem.id })).toMatchObject({ status: "reverted" })
})

test("reject racing an auto-apply, reject first: the proposal stays rejected and is never applied", async () => {
  const d = deps()
  const rpc = proposalsHandlers({ dir: () => d.dir, autonomy: () => "unattended", adapters: { memory } })
  const mem = memoryProposal("race-first")
  saveProposal(d.dir, mem)
  const [rejected, applied] = await Promise.all([rpc["proposals.decide"]!({ id: mem.id, decision: "reject" }), autoApply(d)])
  expect(rejected).toMatchObject({ status: "rejected" })
  expect(applied).toEqual([])
  expect(readProposals(d.dir)[0]?.status).toBe("rejected")
  expect(versions.has("race-first")).toBe(false)
  expect(await rpc["proposals.revert"]!({ id: mem.id })).toMatchObject({ code: "not-applied" })
})

test("null or missing input answers bad-input instead of throwing", async () => {
  const d = deps()
  const rpc = proposalsHandlers({ dir: () => d.dir, autonomy: () => "unattended", adapters: { memory } })
  expect(await rpc["proposals.list"]!(null as any)).toMatchObject({ code: "bad-input" })
  expect(await rpc["proposals.decide"]!(null as any)).toMatchObject({ code: "bad-input" })
  expect(await rpc["proposals.revert"]!(undefined as any)).toMatchObject({ code: "bad-input" })
})

// --- Route producer and same-period watch (WORKBENCH W12) -----------------------------------------

const doneOf = (member: string, first: boolean, at: number): Done => ({
  attemptID: `${member}:${at}`,
  at,
  member,
  label: member,
  cls: "bounded-edit",
  first,
  tunes: 0,
  segments: {},
  text: "",
  explored: false,
})

/** Fixer on fast: a/x#low 2 of 20 first-try, b/y#low 18 of 20. The challenger is clearly above. */
const clearItems = (): Done[] => [
  ...Array.from({ length: 20 }, (_, i) => doneOf("fixer|b/y|low", i < 18, NOW - DAY - i)),
  ...Array.from({ length: 20 }, (_, i) => doneOf("fixer|a/x|low", i < 2, NOW - DAY - i)),
]
const fastTiers = [{ tier: "fast", candidates: ["a/x#low", "b/y#low"] }]
const routeInput = (): RouteInput => ({ tiers: fastTiers, items: clearItems() })

test("producer: adds one pending supervised route proposal, emits proposals.updated, and a second pass adds nothing", async () => {
  const emitted: string[] = []
  const d = { ...deps(), emit: (name: string) => void emitted.push(name) }
  const added = await produceRoutes(d, routeInput)
  expect(added).toHaveLength(1)
  const stored = readProposals(d.dir)
  expect(stored[0]?.kind).toBe("route")
  expect(stored[0]?.status).toBe("pending")
  expect(stored[0]?.ceiling).toBe("supervised")
  expect(stored[0]?.payload.order).toEqual(["b/y#low", "a/x#low"])
  expect(emitted).toEqual(["proposals.updated"])
  expect(await produceRoutes(d, routeInput)).toEqual([])
  expect(readProposals(d.dir)).toHaveLength(1)
})

test("producer: no equal pending or applied proposal is added even under unattended autonomy", async () => {
  const d = deps()
  await produceRoutes(d, routeInput)
  // Applied: still an equal proposal, so no new one.
  const id = readProposals(d.dir)[0]!.id
  expect((await applyProposal(id, "person", d)).ok).toBe(true)
  expect(await produceRoutes(d, routeInput)).toEqual([])
})

test("producer: a tier whose last proposal was rejected inside the watch window gets none; after the window, a new one", async () => {
  const d = deps()
  await produceRoutes(d, routeInput)
  const id = readProposals(d.dir)[0]!.id
  saveProposal(d.dir, { ...readProposals(d.dir)[0]!, status: "rejected", updatedAt: now })
  now = NOW + 3 * DAY
  expect(await produceRoutes(d, routeInput)).toEqual([])
  now = NOW + 8 * DAY
  const again = await produceRoutes(d, routeInput)
  expect(again).toHaveLength(1)
  expect(again[0] !== id).toBe(true)
})

test("producer: no swarm (input undefined) or no challenger produces nothing", async () => {
  const d = deps()
  expect(await produceRoutes(d, () => undefined)).toEqual([])
  expect(await produceRoutes(d, () => ({ tiers: fastTiers, items: [] }))).toEqual([])
  expect(readProposals(d.dir)).toHaveLength(0)
})

/** An unattended route applied with frozen bar `bar`; `displaced` names the member it replaced. */
async function routeApplied(d: ApplyDeps, bar: number): Promise<string> {
  const p = newProposal({
    kind: "route",
    evidence: "fast: b/y first",
    diff: "x",
    payload: { tier: "fast", order: ["b/y#low", "a/x#low"], bar, displaced: "a/x#low" },
    ceiling: "unattended",
    now,
  })
  saveProposal(d.dir, p)
  expect(await autoApply(d)).toEqual([p.id])
  return p.id
}

test("same-period watch: a class-wide drop does not revert (the displaced member dropped too)", async () => {
  const d = deps()
  const id = await routeApplied(d, 0.4)
  // Promoted topped out at 0.3 (below the frozen bar 0.4), but the displaced member's lower bound is 0.1 over the same period.
  const flagged = await watchTick(d, () => ({ hi: 0.3, n: 20, displaced: { lo: 0.1, n: 20 } }))
  expect(flagged).toEqual([])
  expect(readProposals(d.dir).find((p) => p.id === id)?.status).toBe("applied")
  expect(routeOrder.get("fast")).toEqual(["b/y#low", "a/x#low"])
})

test("same-period watch: a real regression reverts (promoted top below the displaced lower bound)", async () => {
  const d = deps()
  const id = await routeApplied(d, 0.4)
  const flagged = await watchTick(d, () => ({ hi: 0.2, n: 20, displaced: { lo: 0.3, n: 20 } }))
  expect(flagged).toEqual([id])
  expect(readProposals(d.dir).find((p) => p.id === id)?.status).toBe("reverted")
  expect(routeOrder.get("fast")).toEqual(["a/x#low", "b/y#low"])
})

test("same-period watch: with too few displaced attempts it falls back to the frozen bar", async () => {
  const d = deps()
  const id = await routeApplied(d, 0.4)
  // Displaced has 5 attempts (< 15): the frozen bar 0.4 decides, so hi 0.3 reverts even though its lower bound is low.
  const flagged = await watchTick(d, () => ({ hi: 0.3, n: 20, displaced: { lo: 0.1, n: 5 } }))
  expect(flagged).toEqual([id])
})

test("same-period watch: without a displaced interval the frozen bar still decides", async () => {
  const d = deps()
  const id = await routeApplied(d, 0.4)
  expect(await watchTick(d, () => ({ hi: 0.5, n: 20 }))).toEqual([])
  expect(await watchTick(d, () => ({ hi: 0.3, n: 20 }))).toEqual([id])
})

test("a failing apply writes the ledger once per attempt, backs off, and stops at MAX_PROPOSAL_FAILURES", async () => {
  const broken: ProposalAdapter = {
    async snapshot() {
      return {}
    },
    async apply() {
      throw new Error("boom")
    },
    async restore() {
      return undefined
    },
  }
  const d = { ...deps(), adapters: { memory: broken } }
  const lines = () => readFileSync(join(d.dir, "proposals.jsonl"), "utf8").trim().split("\n").length
  const mem = memoryProposal("m-fail")
  saveProposal(d.dir, mem)
  const start = lines()
  expect(await autoApply(d)).toEqual([])
  expect(lines()).toBe(start + 1)
  expect(readProposals(d.dir)[0]?.failures).toBe(1)
  // Same tick again: inside the back-off, so no attempt and no ledger line.
  expect(await autoApply(d)).toEqual([])
  expect(lines()).toBe(start + 1)
  now += 60 * 60 * 1000
  await autoApply(d)
  expect(lines()).toBe(start + 2)
  now += 2 * 60 * 60 * 1000
  await autoApply(d)
  expect(lines()).toBe(start + 3)
  expect(readProposals(d.dir)[0]).toMatchObject({ status: "pending", failures: 3 })
  // Stopped: later ticks neither try nor write.
  now += 100 * 60 * 60 * 1000
  expect(await autoApply(d)).toEqual([])
  expect(lines()).toBe(start + 3)
  // The person can still apply it once the adapter works.
  expect((await applyProposal(mem.id, "person", deps())).ok).toBe(true)
  // A success clears the count, so a later automatic revert gets its own MAX_PROPOSAL_FAILURES tries (oracle 171, S3).
  expect(readProposals(d.dir).find((p) => p.id === mem.id)?.failures).toBe(undefined)
})

test("a record of a kind this version does not have (hex, 2.4.41) is neither listed nor counted, and stays in the file", async () => {
  const dir = join(root, "old-kind")
  const old = { ...newProposal({ kind: "memory", evidence: "acmeko → Acmeco", diff: "", payload: {}, ceiling: "supervised", now: NOW }), kind: "hex" }
  saveProposal(dir, old as unknown as Proposal)
  saveProposal(dir, newProposal({ kind: "memory", evidence: "x", diff: "", payload: {}, ceiling: "unattended", now: NOW }))
  expect(readProposals(dir).map((p) => p.kind)).toEqual(["memory"])
  const listed = (await proposalsHandlers({ dir: () => dir })["proposals.list"]!({} as never)) as { items: unknown[] }
  expect(listed.items).toHaveLength(1)
  expect(readFileSync(join(dir, "proposals.jsonl"), "utf8").includes('"hex"')).toBe(true)
})

let failed = 0
for (const [name, fn] of tests) {
  setup()
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (error) {
    failed++
    console.log(`not ok - ${name}: ${(error as Error).message}`)
  }
}
rmSync(root, { recursive: true, force: true })
console.log(`${tests.length - failed}/${tests.length} passed`)
if (failed > 0) process.exit(1)
