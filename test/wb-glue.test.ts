/**
 * Workbench glue (core/workbench-rpc.ts over the real modules): memory.updated on a write, the proposals engine
 * honouring manual / supervised / unattended through the real wiring (memoryAdapter(memoryOpsOf(...)), the timer),
 * and memory.effect / the project scope fed by the usage store (a fake client here; the daemon is not started).
 * Fakes only: temp wiki, temp memory and proposal dirs, a fixed clock. The apex state directory is not touched.
 * Run: sh /tmp/opencode/build/t.sh test/wb-glue.test.ts
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listEntries, readPages, readSnapshot, setMemoryUpdatedSink, setProjectFilter, type MemoryAdminDeps, type MemoryUpdated } from "../core/memory-admin.js"
import { appendRecall, type RecallLine } from "../core/recall-ledger.js"
import { buildRecallIndex } from "../core/wiki-recall.js"
import { memoryAdapter, autoApply, applyProposal, revertProposal, watchTick, type ProposalAdapter } from "../core/proposal-apply.js"
import { newProposal, readProposals, regressed, saveProposal, type Autonomy } from "../core/proposals.js"
import { proposalsHandlers, type ProposalsDeps } from "../core/wb-proposals-rpc.js"
import { applyDepsOf, memoryOpsOf, memoryScope, quietNote, routeObserver, setWorkbenchSinks, startProposalsTimer, workbenchHandlers } from "../core/workbench-rpc.js"
import { publishMaintAlert } from "../core/wb-maint-rpc.js"
import { announceLearnPending } from "../core/learn-bridge.js"
import { appendLine } from "../core/metrics-ledger.js"
import { LedgerCache } from "../core/metrics-stats.js"
import type { UsageClient } from "../core/usage-client.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

const DAY = 86_400_000
const NOW = new Date(2026, 11, 21, 12, 0).getTime()

const SAMPLE_ENTITY = ["## facts", "- Deploy target: Easypanel on acmeco ⟨src:user⟩", "", "## prefers", "- Terse replies ⟨src:agent⟩", ""].join("\n")
const SAMPLE_LOG = [
  "## 2026-12-10 09:00 · Rollback procedure",
  "Source: user · p",
  "Evidence: rollback drill",
  "Redeploy the previous image tag and check the health route.",
  "",
  "## 2026-01-05 10:00 · Old stack note",
  "Source: user · p",
  "The legacy queue runs on the old broker.",
  "",
].join("\n")

interface Fixture {
  readonly root: string
  readonly admin: MemoryAdminDeps
  readonly proposals: string
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "wb-glue-"))
  const wiki = join(root, "wiki")
  const memoryDir = join(root, "memory")
  const proposals = join(root, "proposals")
  mkdirSync(join(wiki, "entities"), { recursive: true })
  mkdirSync(join(wiki, "log"), { recursive: true })
  mkdirSync(memoryDir, { recursive: true })
  mkdirSync(proposals, { recursive: true })
  writeFileSync(join(wiki, "entities", "Infra.md"), SAMPLE_ENTITY)
  writeFileSync(join(wiki, "log", "2026-12.md"), SAMPLE_LOG)
  return { root, admin: { wikiDir: wiki, memoryDir, now: () => NOW }, proposals }
}

const idOf = (f: Fixture, needle: string): string => {
  const hit = buildRecallIndex(readPages(f.admin.wikiDir)).entries.find((entry) => entry.title.includes(needle) || entry.body.includes(needle))
  if (!hit) throw new Error(`no entry with ${needle}`)
  return hit.key
}

const supersededTitles = (f: Fixture): string[] =>
  listEntries(f.admin, { scope: "global", state: "superseded" }).entries.map((entry) => entry.title)

function line(partial: Partial<RecallLine> & Pick<RecallLine, "rootID" | "arm" | "ids" | "sessionID" | "at">): RecallLine {
  return { kind: "prompt", chars: 10, queryHash: "000000000000", topScore: 1, latencyMs: 1, ranker: "lexical", ...partial }
}

/** The proposals deps as ui.ts builds them: the real memory adapter over the real memory operations. */
function depsOf(f: Fixture, autonomy: () => Autonomy, notes: string[]): ProposalsDeps {
  return {
    dir: () => f.proposals,
    autonomy,
    cap: () => 3,
    watchDays: () => 7,
    adapters: { memory: memoryAdapter(memoryOpsOf(f.admin)) },
    emit: () => undefined,
    note: async (text) => {
      notes.push(text)
    },
    now: () => NOW,
  }
}

const memoryProposal = (f: Fixture, id: string) =>
  newProposal({ kind: "memory", evidence: "old stack note is stale", diff: `supersede ${id}`, payload: { id }, ceiling: "unattended", now: NOW })

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  const plan = { view: async () => ({ rootID: "r", view: null }) }

  // --- 1. memory.updated on an update ------------------------------------------------------------
  console.log("memory.updated")
  {
    const f = fixture()
    const events: MemoryUpdated[] = []
    // The sink ui.ts sets: every write is forwarded as memory.updated.
    setMemoryUpdatedSink((data) => events.push({ ...data }))
    const scope = memoryScope({ client: { call: async () => ({}) }, directory: f.root, memoryDir: f.admin.memoryDir, now: () => NOW })
    const on = workbenchHandlers({ plan, memory: scope, memoryAdmin: f.admin }, () => true)
    const reply = await on["memory.update"]!({ id: idOf(f, "Terse replies"), text: "Terse replies, always" })
    check("an update answers ok", reply.status === "ok", reply)
    check("an update emits memory.updated with op update", events.length === 1 && events[0]?.op === "update", events)
    setMemoryUpdatedSink(undefined)
  }

  // --- 2. auto-apply honours manual, supervised and unattended ---------------------------------
  console.log("auto-apply by autonomy")
  {
    // manual: nothing applied by the engine or the person.
    const f = fixture()
    const notes: string[] = []
    const id = idOf(f, "Old stack note")
    const proposal = memoryProposal(f, id)
    saveProposal(f.proposals, proposal)
    const d = depsOf(f, () => "manual", notes)
    check("manual: the engine applies nothing", (await autoApply(applyDepsOf(d))).length === 0)
    check("manual: the person's approval is refused", (await proposalsHandlers(d)["proposals.decide"]!({ id: proposal.id, decision: "approve" })).code === "manual")
    check("manual: the entry is untouched", supersededTitles(f).length === 0, supersededTitles(f))
  }
  {
    // supervised: the engine waits; the person's approval applies it as supervised.
    const f = fixture()
    const notes: string[] = []
    const proposal = memoryProposal(f, idOf(f, "Old stack note"))
    saveProposal(f.proposals, proposal)
    const d = depsOf(f, () => "supervised", notes)
    check("supervised: the engine does not apply it", (await autoApply(applyDepsOf(d))).length === 0)
    check("supervised: still untouched before approval", supersededTitles(f).length === 0)
    const approved = await proposalsHandlers(d)["proposals.decide"]!({ id: proposal.id, decision: "approve" })
    check("supervised: the person's approval applies it", approved.status === "applied", approved)
    check("supervised: the entry is superseded after approval", supersededTitles(f).some((title) => title.includes("Old stack note")), supersededTitles(f))
    check("supervised: no unattended note", notes.length === 0, notes)
  }
  {
    // unattended: the engine applies within the ceiling, and leaves a quiet note.
    const f = fixture()
    const notes: string[] = []
    const proposal = memoryProposal(f, idOf(f, "Old stack note"))
    saveProposal(f.proposals, proposal)
    const d = depsOf(f, () => "unattended", notes)
    const applied = await autoApply(applyDepsOf(d))
    check("unattended: the engine applies it", applied.length === 1 && applied[0] === proposal.id, applied)
    check("unattended: the entry is superseded", supersededTitles(f).some((title) => title.includes("Old stack note")), supersededTitles(f))
    check("unattended: a quiet note is left", notes.length === 1 && notes[0]!.includes("applied unattended"), notes)
  }
  {
    // The timer runs the same passes: one owner, auto-apply on a tick, and no pass while manual.
    const f = fixture()
    const notes: string[] = []
    const proposal = memoryProposal(f, idOf(f, "Old stack note"))
    saveProposal(f.proposals, proposal)
    // One timer per owner: the registry (core/workbench-gate.ts) starts exactly one. Here the owner is unattended.
    const stop = startProposalsTimer(depsOf(f, () => "unattended", notes), 10, () => true)
    await sleep(60)
    check("timer: the owner (unattended) applies on a tick", supersededTitles(f).length === 1, supersededTitles(f))
    stop()
  }

  // --- 3. memory.effect and the project scope from the usage store ----------------------------
  console.log("memory.effect and project scope")
  {
    const f = fixture()
    const rollback = idOf(f, "Rollback procedure")
    const terse = idOf(f, "Terse replies")
    // Session s1 is in project p1 (this directory); s2 is in project p2.
    appendRecall(line({ rootID: "r1", arm: "deliver", ids: [rollback], sessionID: "s1", at: NOW - DAY }), f.admin.memoryDir)
    appendRecall(line({ rootID: "r2", arm: "holdout", ids: [rollback], sessionID: "s3", at: NOW - DAY }), f.admin.memoryDir)
    appendRecall(line({ rootID: "r4", arm: "deliver", ids: [terse], sessionID: "s2", at: NOW - DAY }), f.admin.memoryDir)
    const calls: string[] = []
    const fake: UsageClient = {
      async call(method) {
        calls.push(method)
        if (method === "sessions")
          return {
            sessions: [
              { id: "s1", parentID: null, projectID: "p1", directory: f.root },
              { id: "s3", parentID: null, projectID: "p1", directory: f.root },
              { id: "s2", parentID: null, projectID: "p2", directory: "/elsewhere" },
            ],
          }
        if (method === "stats")
          return {
            stats: {
              r1: { steps: 10, tokens: 5000, toolCalls: 4, toolErrors: 0, corrections: 0 },
              r2: { steps: 8, tokens: 6400, toolCalls: 4, toolErrors: 1, corrections: 1 },
              r4: { steps: 5, tokens: 500, toolCalls: 1, toolErrors: 0, corrections: 0 },
            },
          }
        return {}
      },
    }
    const scope = memoryScope({ client: fake, directory: f.root, memoryDir: f.admin.memoryDir, now: () => NOW })
    setProjectFilter(scope.projectFilter)
    const on = workbenchHandlers({ plan, memory: scope, memoryAdmin: f.admin, proposals: { dir: () => f.proposals } }, () => true)

    const effect = await on["memory.effect"]!({ days: 7 })
    check("memory.effect: the deliver arm has a value", effect.arms !== undefined && (effect.arms as any).deliver.tokensPerStep !== null, effect)
    check("memory.effect: the holdout arm has a value", (effect.arms as any).holdout.tokensPerStep !== null, effect)
    check("memory.effect: the usage store was asked for sessions and stats", calls.includes("sessions") && calls.includes("stats"), calls)

    const project = await on["memory.list"]!({ scope: "project", sort: "title" })
    const ids = ((project.entries as Array<{ id: string }>) ?? []).map((entry) => entry.id)
    check("project scope: lists the entry delivered in this project", ids.includes(rollback) && project.scopeApplied === "project", project)
    check("project scope: leaves out the entry delivered only in another project", !ids.includes(terse), ids)
    const global = await on["memory.list"]!({ scope: "global", sort: "title" })
    check("global scope: lists both entries", ((global.entries as Array<{ id: string }>) ?? []).length >= 2, global)
  }

  // --- 4. route watch: the observer reads the ledger after appliedAt; the timer reverts a regression ---
  console.log("route watch")
  {
    const f = fixture()
    const ledgerDir = join(f.root, "ledger")
    mkdirSync(ledgerDir, { recursive: true })
    const appliedAt = NOW
    // Closed attempts of fixer · p/m#high: 20 after appliedAt (none first-try), 5 before (all first-try, ignored).
    let seq = 0
    const attempt = (daysAgo: number, first: boolean) => {
      seq++
      const at = NOW - daysAgo * DAY - seq * 1000
      const attemptID = `w${seq}:1:1`
      appendLine(ledgerDir, { t: "open", v: 1, at, attemptID, rootID: `w${seq}`, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", expectedMin: 20, size: "S", rationale: "", briefLen: 1 } as never)
      appendLine(ledgerDir, { t: "link", v: 1, at: at + 1, attemptID, childSessionID: `c${seq}`, role: "fixer", requestedModel: "p/m#high" } as never)
      appendLine(ledgerDir, { t: "close", v: 1, at: at + 2, attemptID, outcome: "delivered", actualModel: "p/m#high", wallMin: 10, blockedMin: 0, costUSD: 0.1 } as never)
      appendLine(ledgerDir, { t: "note", v: 1, at: at + 3, attemptID, verified: first } as never)
    }
    for (let i = 0; i < 20; i++) attempt(-1 - i * 0.5, false)
    for (let i = 0; i < 5; i++) attempt(40 + i, true)
    const cache = new LedgerCache(ledgerDir)
    const observe = routeObserver(cache, () => NOW)

    const route = newProposal({
      kind: "route",
      evidence: "fast: p/m#high first",
      diff: "x",
      payload: { tier: "fast", order: ["p/m#high", "p/x#low"], bar: 0.4 },
      ceiling: "unattended",
      now: appliedAt,
    })
    const observed = observe({ ...route, appliedAt, watch: { until: appliedAt + 7 * DAY, bar: 0.4 } })
    check("observer: counts only attempts after appliedAt (n = 20)", observed?.n === 20, observed)
    check("observer: the interval top is low for 0 of 20 first-try", observed !== undefined && observed.hi < 0.4, observed)
    check("observer: non-route kinds answer undefined", observe({ ...route, kind: "memory", appliedAt }) === undefined)
    check("observer: an unapplied route answers undefined", observe({ ...route }) === undefined)

    // Timer pass: the route was applied unattended, then the member regressed. The pass reverts it on its own.
    const routeOrder = new Map<string, string[] | undefined>([["fast", ["p/x#low", "p/m#high"]]])
    const routeAdapter: ProposalAdapter = {
      async snapshot(p) {
        return { tier: String(p.payload.tier), previous: routeOrder.get(String(p.payload.tier)) ?? null }
      },
      async apply(p) {
        routeOrder.set(String(p.payload.tier), [...(p.payload.order as string[])])
      },
      async restore(_p, snap) {
        const { tier, previous } = snap as { tier: string; previous: string[] | null }
        routeOrder.set(tier, previous ?? undefined)
      },
    }
    const notesTimer: string[] = []
    const timerDeps = { ...depsOf(f, () => "unattended", notesTimer), adapters: { route: routeAdapter }, observe }
    saveProposal(f.proposals, route)
    const applied = await applyProposal(route.id, "auto", applyDepsOf(timerDeps))
    check("timer: the unattended route applies", applied.ok === true, applied)
    const stop = startProposalsTimer(timerDeps, 10, () => true)
    await sleep(60)
    stop()
    const after = readProposals(f.proposals).find((p) => p.id === route.id)
    check("timer: the watch observer reverts the regressed route", after?.status === "reverted", after)
    check("timer: the tier order is back to the original", JSON.stringify(routeOrder.get("fast")) === JSON.stringify(["p/x#low", "p/m#high"]), routeOrder.get("fast"))
    check("timer: a quiet regression note is left", notesTimer.some((text) => text.includes("regression")), notesTimer)

    // Under manual the timer watches but never reverts by itself and leaves no note; the person may still revert.
    const manualRoute = newProposal({
      kind: "route",
      evidence: "fast: p/m#high first",
      diff: "x",
      payload: { tier: "fast", order: ["p/m#high", "p/x#low"], bar: 0.4 },
      ceiling: "unattended",
      now: NOW,
    })
    saveProposal(f.proposals, manualRoute)
    const notesManual: string[] = []
    const manualDeps = { ...depsOf(f, () => "unattended", notesManual), adapters: { route: routeAdapter }, observe }
    check("manual watch: the route applies unattended first", (await applyProposal(manualRoute.id, "auto", applyDepsOf(manualDeps))).ok === true)
    const manualTimerDeps = { ...manualDeps, autonomy: () => "manual" as const }
    notesManual.length = 0
    const stopManual = startProposalsTimer(manualTimerDeps, 10, () => true)
    await sleep(60)
    stopManual()
    const marked = readProposals(f.proposals).find((p) => p.id === manualRoute.id)
    check("manual watch: the regression only marks revertProposed", marked?.status === "applied" && marked?.revertProposed === true, marked)
    check("manual watch: the tier order is not reverted by the engine", JSON.stringify(routeOrder.get("fast")) === JSON.stringify(["p/m#high", "p/x#low"]), routeOrder.get("fast"))
    check("manual watch: no quiet note for the regression", notesManual.length === 0, notesManual)
    const byPerson = await revertProposal(manualRoute.id, applyDepsOf(manualTimerDeps))
    check("manual: the person may revert the applied route", byPerson.ok === true && byPerson.ok && byPerson.proposal.status === "reverted", byPerson)
    check("manual: the revert restores the tier order", JSON.stringify(routeOrder.get("fast")) === JSON.stringify(["p/x#low", "p/m#high"]), routeOrder.get("fast"))
  }

  // --- 4b. quiet notes to the newest root session, and the same-period observer on a real ledger ----
  console.log("quiet note and same-period watch")
  {
    const f = fixture()
    const sent: Array<Record<string, unknown>> = []
    const note = quietNote({
      list: async () => [
        { id: "old", time: { updated: 1 } },
        { id: "sub", parentID: "old", time: { updated: 99 } },
        { id: "newest", time: { updated: 50 } },
      ],
      synthetic: async (input) => {
        sent.push(input as Record<string, unknown>)
      },
    })
    const d = { ...depsOf(f, () => "unattended", []), note }
    const mem = memoryProposal(f, idOf(f, "Old stack note"))
    saveProposal(f.proposals, mem)
    await autoApply(applyDepsOf(d))
    check("quiet note: one synthetic to the newest root session (sub-sessions skipped)", sent.length === 1 && sent[0]!.sessionID === "newest", sent)
    check("quiet note: resume false, no description", sent[0]?.resume === false && sent[0]?.description === undefined && String(sent[0]?.text).includes("applied unattended"), sent)
    check("quiet note: the text is kept in the proposal's reason", readProposals(f.proposals).find((p) => p.id === mem.id)?.reason?.includes("applied unattended") === true)

    const none: Array<Record<string, unknown>> = []
    await quietNote({ list: async () => [], synthetic: async (input) => void none.push(input as Record<string, unknown>) })("no root")
    check("quiet note: no root session, nothing sent", none.length === 0, none)
  }
  {
    // Automatic revert: the quiet note goes out with the regression text.
    const f = fixture()
    const sent: Array<Record<string, unknown>> = []
    const order = new Map<string, string[] | undefined>([["fast", ["a/x#low", "b/y#low"]]])
    const adapter: ProposalAdapter = {
      async snapshot(p) {
        return { tier: String(p.payload.tier), previous: order.get(String(p.payload.tier)) ?? null }
      },
      async apply(p) {
        order.set(String(p.payload.tier), [...(p.payload.order as string[])])
      },
      async restore(_p, snap) {
        const { tier, previous } = snap as { tier: string; previous: string[] | null }
        order.set(tier, previous ?? undefined)
      },
    }
    const note = quietNote({
      list: async () => [{ id: "root", time: { updated: 1 } }],
      synthetic: async (input) => void sent.push(input as Record<string, unknown>),
    })
    const d = { ...depsOf(f, () => "unattended", []), adapters: { route: adapter }, note }
    const route = newProposal({
      kind: "route",
      evidence: "fast: b/y first",
      diff: "x",
      payload: { tier: "fast", order: ["b/y#low", "a/x#low"], bar: 0.4 },
      ceiling: "unattended",
      now: NOW,
    })
    saveProposal(f.proposals, route)
    const applied = await autoApply(applyDepsOf(d))
    check("auto-apply: the unattended route applies", applied.length === 1 && applied[0] === route.id, applied)
    const flagged = await watchTick(applyDepsOf(d), () => ({ hi: 0.3, n: 20 }))
    check("auto-revert: the regression is flagged and reverted", flagged.length === 1 && readProposals(f.proposals)[0]?.status === "reverted", flagged)
    const revertNote = sent.find((s) => String(s.text).includes("regression"))
    check("auto-revert: one quiet note to the root session, resume false", revertNote?.sessionID === "root" && revertNote?.resume === false, sent)
    check("auto-revert: the text is kept in reason", readProposals(f.proposals)[0]?.reason?.includes("regression") === true)
  }
  {
    // Same-period observer on a real ledger: the promoted member fixer|p/m|high and the displaced fixer|p/x|low.
    const attemptsOf = (model: string, base: number, total: number, firstTry: number, dir: string) => {
      const tag = model.replace(/\W/g, "")
      for (let i = 0; i < total; i++) {
        const attemptID = `${tag}${base + i}:1:1`
        const at = NOW + DAY + (base + i) * 1000
        appendLine(dir, { t: "open", v: 1, at, attemptID, rootID: `${tag}${base + i}`, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", expectedMin: 20, size: "S", rationale: "", briefLen: 1 } as never)
        appendLine(dir, { t: "link", v: 1, at: at + 1, attemptID, childSessionID: `c${attemptID}`, role: "fixer", requestedModel: model } as never)
        appendLine(dir, { t: "close", v: 1, at: at + 2, attemptID, outcome: "delivered", actualModel: model, wallMin: 10, blockedMin: 0, costUSD: 0.1 } as never)
        appendLine(dir, { t: "note", v: 1, at: at + 3, attemptID, verified: i < firstTry } as never)
      }
    }
    const scenario = (promotedFirst: number, displacedFirst: number, name: string) => {
      const f = fixture()
      const dir = join(f.root, `ledger-${name}`)
      mkdirSync(dir, { recursive: true })
      attemptsOf("p/m#high", 0, 20, promotedFirst, dir)
      attemptsOf("p/x#low", 100, 20, displacedFirst, dir)
      const observe = routeObserver(new LedgerCache(dir), () => NOW + 2 * DAY)
      const watched = newProposal({
        kind: "route",
        evidence: "fast",
        diff: "x",
        payload: { tier: "fast", order: ["p/m#high", "p/x#low"], bar: 0.4, displaced: "p/x#low" },
        ceiling: "unattended",
        now: NOW,
      })
      return observe({ ...watched, appliedAt: NOW, watch: { until: NOW + 7 * DAY, bar: 0.4 } })
    }
    // Real regression: the promoted member 0 of 20 first-try, the displaced 18 of 20 over the same period.
    const real = scenario(0, 18, "real")
    check("same-period: the observer reports the displaced lower bound", real?.displaced?.n === 20 && (real?.displaced?.lo ?? 0) > (real?.hi ?? 1), real)
    check("same-period: a real regression reverts", regressed({ until: NOW + 7 * DAY, bar: 0.4 }, real) === true, real)
    // Class-wide drop: both 0 of 20 over the same period. The frozen bar 0.4 would say regression; the same-period bar does not.
    const classWide = scenario(0, 0, "classwide")
    check("same-period: a class-wide drop does not revert", regressed({ until: NOW + 7 * DAY, bar: 0.4 }, classWide) === false, classWide)
  }
  {
    // 2.5.2 review: the watch applies the whole first-try rule (history) and leaves flagged attempts out.
    const g = fixture()
    const row = (dir: string, id: string, o: { role?: string; closes?: string[]; planGen?: number }) => {
      const at = NOW + DAY + Number(id.replace(/\D/g, "")) * 1000
      const attemptID = `${id}:1:1`
      appendLine(dir, { t: "open", v: 1, at, attemptID, rootID: id, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, ...(o.planGen ? { planGen: o.planGen } : {}), taskClass: "bounded-edit", expectedMin: 20, size: "S", rationale: "", briefLen: 1 } as never)
      appendLine(dir, { t: "link", v: 1, at: at + 1, attemptID, childSessionID: `c${id}`, role: o.role ?? "fixer", requestedModel: "p/m#high" } as never)
      for (const [i, outcome] of (o.closes ?? ["delivered"]).entries())
        appendLine(dir, { t: "close", v: 1, at: at + 2 + i, attemptID, outcome, actualModel: "p/m#high", wallMin: 10, blockedMin: 0, costUSD: 0.1 } as never)
      appendLine(dir, { t: "note", v: 1, at: at + 5, attemptID, verified: true } as never)
    }
    const plain = join(g.root, "ledger-plain")
    const retried = join(g.root, "ledger-failed-then-delivered")
    const flaggedDir = join(g.root, "ledger-flagged")
    for (const dir of [plain, retried, flaggedDir]) mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 20; i++) {
      row(plain, `pl${i}`, {})
      row(retried, `fd${i}`, { closes: ["failed", "delivered"] })
    }
    for (let i = 0; i < 30; i++) row(flaggedDir, `fl${i}`, i < 20 ? {} : { role: "explore" })
    const watched = newProposal({ kind: "route", evidence: "fast", diff: "x", payload: { tier: "fast", order: ["p/m#high"], bar: 0.4 }, ceiling: "unattended", now: NOW })
    const look = (dir: string) => routeObserver(new LedgerCache(dir), () => NOW + 2 * DAY)({ ...watched, appliedAt: NOW, watch: { until: NOW + 7 * DAY, bar: 0.4 } })
    const a = look(plain)
    const b = look(retried)
    check("watch: failed then delivered is not first (history applied)", a?.n === 20 && b?.n === 20 && (b?.hi ?? 1) < (a?.hi ?? 0), { a, b })
    const c = look(flaggedDir)
    check("watch: flagged attempts are in neither k nor n (20 of 30 kept)", c?.n === 20, c)
  }
  {
    // Unjudged attempts are outside the watch interval (METRICS.md §5): 20 judged not first try, 15 nobody judged.
    const f = fixture()
    const dir = join(f.root, "ledger-unjudged")
    mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 35; i++) {
      const attemptID = `uj${i}:1:1`
      const at = NOW + DAY + i * 1000
      appendLine(dir, { t: "open", v: 1, at, attemptID, rootID: `uj${i}`, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", expectedMin: 20, size: "S", rationale: "", briefLen: 1 } as never)
      appendLine(dir, { t: "link", v: 1, at: at + 1, attemptID, childSessionID: `cuj${i}`, role: "fixer", requestedModel: "p/m#high" } as never)
      appendLine(dir, { t: "close", v: 1, at: at + 2, attemptID, outcome: "delivered", actualModel: "p/m#high", wallMin: 10, blockedMin: 0, costUSD: 0.1 } as never)
      if (i < 20) appendLine(dir, { t: "note", v: 1, at: at + 3, attemptID, verified: false } as never)
    }
    const observe = routeObserver(new LedgerCache(dir), () => NOW + 2 * DAY)
    const watched = newProposal({ kind: "route", evidence: "fast", diff: "x", payload: { tier: "fast", order: ["p/m#high"], bar: 0.4 }, ceiling: "unattended", now: NOW })
    const seen = observe({ ...watched, appliedAt: NOW, watch: { until: NOW + 7 * DAY, bar: 0.4 } })
    check("watch: unjudged attempts are not in n (20 judged of 35 closed)", seen?.n === 20, seen)
    // Only unjudged attempts after the apply: nothing to judge yet, so no interval.
    const g = fixture()
    const onlyUnjudged = join(g.root, "ledger-only-unjudged")
    mkdirSync(onlyUnjudged, { recursive: true })
    for (let i = 0; i < 20; i++) {
      const attemptID = `ou${i}:1:1`
      const at = NOW + DAY + i * 1000
      appendLine(onlyUnjudged, { t: "open", v: 1, at, attemptID, rootID: `ou${i}`, stepID: 1, goalVersion: 1, attempt: 1, pid: 1, taskClass: "bounded-edit", expectedMin: 20, size: "S", rationale: "", briefLen: 1 } as never)
      appendLine(onlyUnjudged, { t: "link", v: 1, at: at + 1, attemptID, childSessionID: `cou${i}`, role: "fixer", requestedModel: "p/m#high" } as never)
      appendLine(onlyUnjudged, { t: "close", v: 1, at: at + 2, attemptID, outcome: "delivered", actualModel: "p/m#high", wallMin: 10, blockedMin: 0, costUSD: 0.1 } as never)
    }
    const none = routeObserver(new LedgerCache(onlyUnjudged), () => NOW + 2 * DAY)({ ...watched, appliedAt: NOW, watch: { until: NOW + 7 * DAY, bar: 0.4 } })
    check("watch: 20 unjudged attempts give no interval (they never read as 0 of 20)", none === undefined, none)
  }

  // --- 5. GUI sinks: maint.alert and learn.pending reach the emitter; memory.updated too; teardown clears them ----------
  console.log("sinks")
  {
    const emitted: Array<[string, Record<string, unknown>]> = []
    const clear = setWorkbenchSinks((name, data) => emitted.push([name, data]))
    publishMaintAlert({ rung: 6, sessionID: "s1" })
    check("maint.alert sink reaches the UI emitter", emitted.length === 1 && emitted[0]![0] === "maint.alert" && emitted[0]![1].rung === 6, emitted)
    announceLearnPending({ added: 2, skills: 0, pending: 7, id: "g1" })
    check("learn.pending sink reaches the UI emitter with the counts", emitted.length === 2 && emitted[1]![0] === "learn.pending" && emitted[1]![1].pending === 7, emitted)
    clear()
    publishMaintAlert({ rung: 6 })
    announceLearnPending({ added: 1, skills: 0, pending: 8, id: "g2" })
    check("teardown clears the maint.alert and learn.pending sinks", emitted.length === 2, emitted)
  }

  // --- 6. memory revert on an entry that was never snapshotted restores the original ---------------------
  console.log("memory baseline")
  {
    const f = fixture()
    const notes: string[] = []
    const original = readFileSync(join(f.admin.wikiDir, "entities", "Infra.md"), "utf8")
    const id = idOf(f, "Deploy target")
    check("no snapshot exists before the first change", readSnapshot(f.admin.memoryDir, id) === undefined)
    const proposal = newProposal({ kind: "memory", evidence: "deploy target is stale", diff: `supersede ${id}`, payload: { id }, ceiling: "unattended", now: NOW })
    saveProposal(f.proposals, proposal)
    const applied = await applyProposal(proposal.id, "auto", applyDepsOf(depsOf(f, () => "unattended", notes)))
    check("the change applies", applied.ok === true, applied)
    check("the entry is superseded after the change", readFileSync(join(f.admin.wikiDir, "entities", "Infra.md"), "utf8") !== original)
    const reverted = await revertProposal(proposal.id, applyDepsOf(depsOf(f, () => "unattended", notes)))
    check("revert of a never-snapshotted entry succeeds", reverted.ok === true, reverted)
    check("revert restores the original bytes", readFileSync(join(f.admin.wikiDir, "entities", "Infra.md"), "utf8") === original)
    check("the baseline snapshot is stored by the memory ops", ((await memoryOpsOf(f.admin).version(id)) ?? -1) >= 0)
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

await main()
