/**
 * Reverting a memory proposal must not overwrite what was edited after it was applied (2.4.3). The memory adapter
 * keeps the version the apply left (`after`); a revert whose memory moved on (an update from the person, an outside
 * edit to the page) is refused with a reason, the proposal stays applied and the edit stays. Proposals applied before
 * 2.4.3 have no `after` and revert as they did.
 * Run: bun test/proposal-revert-guard.test.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readPages, updateEntry, type MemoryAdminDeps } from "../core/memory-admin.js"
import { buildRecallIndex } from "../core/wiki-recall.js"
import { memoryAdapter, applyProposal, revertProposal, watchTick } from "../core/proposal-apply.js"
import { newProposal, readProposals, saveProposal } from "../core/proposals.js"
import { memoryOpsOf } from "../core/workbench-rpc.js"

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

const NOW = new Date(2026, 11, 21, 12, 0).getTime()
const PAGE = ["## facts", "- Deploy target: Easypanel on solverius ⟨src:user⟩", "", "## prefers", "- Terse replies ⟨src:agent⟩", ""].join("\n")

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "revert-guard-"))
  const wiki = join(root, "wiki")
  const memoryDir = join(root, "memory")
  const proposals = join(root, "proposals")
  for (const dir of [join(wiki, "entities"), join(wiki, "log"), memoryDir, proposals]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(wiki, "entities", "Infra.md"), PAGE)
  const admin: MemoryAdminDeps = { wikiDir: wiki, memoryDir, now: () => NOW }
  const deps = {
    dir: proposals,
    autonomy: () => "supervised" as const,
    cap: () => 3,
    watchDays: () => 7,
    adapters: { memory: memoryAdapter(memoryOpsOf(admin)) },
    emit: () => undefined,
    note: async () => undefined,
    now: () => NOW,
  }
  const id = buildRecallIndex(readPages(wiki)).entries.find((e) => e.body.includes("Terse replies") || e.title.includes("Terse replies"))!.key
  const proposal = newProposal({ kind: "memory", evidence: "stale", diff: `supersede ${id}`, payload: { id, bar: 0.9 }, ceiling: "unattended", now: NOW })
  saveProposal(proposals, proposal)
  const page = join(wiki, "entities", "Infra.md")
  return { admin, deps, id, proposal, page }
}

console.log("[no later edit: the revert goes through]")
{
  const f = fixture()
  const applied = await applyProposal(f.proposal.id, "person", f.deps)
  check("applied", applied.ok === true, applied)
  check("the snapshot remembers the version the apply left", typeof (readProposals(f.deps.dir)[0]!.snapshot as { after?: number }).after === "number")
  check("the entry is marked superseded", readFileSync(f.page, "utf8").includes("⟨sup⟩"))
  const reverted = await revertProposal(f.proposal.id, f.deps)
  check("reverted", reverted.ok === true, reverted)
  check("the page is back", readFileSync(f.page, "utf8") === PAGE)
}

console.log("[edited through the admin API after the apply]")
{
  const f = fixture()
  await applyProposal(f.proposal.id, "person", f.deps)
  const edit = updateEntry(f.admin, f.id, "Terse replies, always in Spanish")
  check("the later edit is written", !("code" in edit), edit)
  const afterEdit = readFileSync(f.page, "utf8")
  const reverted = await revertProposal(f.proposal.id, f.deps)
  check("the revert is refused", reverted.ok === false && reverted.code === "edited-since", reverted)
  check("with a clear reason", !reverted.ok && reverted.reason.includes("edited after this proposal was applied"), reverted)
  check("the later edit is still on the page", readFileSync(f.page, "utf8") === afterEdit && afterEdit.includes("always in Spanish"))
  const stored = readProposals(f.deps.dir)[0]!
  check("the proposal stays applied and no failure is counted", stored.status === "applied" && !stored.failures, stored)
}

console.log("[edited outside apex after the apply]")
{
  const f = fixture()
  await applyProposal(f.proposal.id, "person", f.deps)
  writeFileSync(f.page, readFileSync(f.page, "utf8").replace("Terse replies", "Terse replies (hand edit)"))
  const afterEdit = readFileSync(f.page, "utf8")
  const reverted = await revertProposal(f.proposal.id, f.deps)
  check("refused too", reverted.ok === false && reverted.code === "edited-since", reverted)
  check("the hand edit is kept", readFileSync(f.page, "utf8") === afterEdit)
}

console.log("[applied before 2.4.3: no `after`, reverts as before]")
{
  const f = fixture()
  await applyProposal(f.proposal.id, "person", f.deps)
  const stored = readProposals(f.deps.dir)[0]!
  const { after: _after, ...legacy } = stored.snapshot as { id: string; version: number; after?: number }
  saveProposal(f.deps.dir, { ...stored, snapshot: legacy })
  updateEntry(f.admin, f.id, "Terse replies, edited")
  const reverted = await revertProposal(f.proposal.id, f.deps)
  check("an old snapshot still reverts", reverted.ok === true, reverted)
}

console.log("[the automatic revert never overwrites either]")
{
  const f = fixture()
  const deps = { ...f.deps, autonomy: () => "unattended" as const }
  await applyProposal(f.proposal.id, "auto", deps)
  const stored = readProposals(deps.dir)[0]!
  check("applied unattended with a watch window", stored.mode === "unattended" && stored.watch !== undefined, stored)
  updateEntry(f.admin, f.id, "Terse replies, edited later")
  const afterEdit = readFileSync(f.page, "utf8")
  const flagged = await watchTick(deps, () => ({ hi: 0.1, n: 1000 }))
  const now = readProposals(deps.dir)[0]!
  check("the regression is flagged", flagged.length === 1 || now.revertProposed === true, { flagged, now })
  check("the proposal is left for the person, not reverted", now.status === "applied" && now.revertProposed === true, now)
  check("the later edit is kept", readFileSync(f.page, "utf8") === afterEdit)
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
