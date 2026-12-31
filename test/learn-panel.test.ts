/**
 * Learn proposals in the workbench (2.5.4): `learn.list` (mapped and ranked), `learn.decide` (only through the learn
 * controller's approve and reject), the `learn.pending` announcement of a learning pass (counts only) and its way to the
 * GUI emitters. Fakes and a temporary store only. Run: bun test/learn-panel.test.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const S = await import(`${APEX}/core/learn-store.ts`)
const L = await import(`${APEX}/learn.ts`)
const { learnHandlers } = await import(`${APEX}/core/wb-learn-rpc.ts`)
const B = await import(`${APEX}/core/learn-bridge.ts`)
const { setWorkbenchSinks } = await import(`${APEX}/core/workbench-rpc.ts`)
const { UI_RPC_DEFINITION } = await import(`${APEX}/rpc-ui.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`)
  }
}

const root = mkdtempSync(join(tmpdir(), "apex-learn-panel-"))
const NOW = Date.UTC(2026, 11, 20, 12)
const DAY = 86_400_000
let dirs = 0
const freshDir = () => {
  const dir = join(root, `store-${++dirs}`)
  mkdirSync(dir, { recursive: true })
  return dir
}
const base = (over: Record<string, unknown>) => ({
  rootID: "root_a",
  type: "lesson",
  title: "A title",
  body: "Body text.",
  evidence: "«quote»",
  confidence: "medium",
  flags: [],
  status: "staged",
  staged: { action: "create", target: "log" },
  createdAt: NOW - 5 * DAY,
  updatedAt: NOW - 5 * DAY,
  ...over,
})

try {
  console.log("\n## learn.list: the pending learn proposals, mapped and ranked")
  {
    const dir = freshDir()
    S.addProposals(dir, [
      base({ id: "prop_once", title: "Seen once lesson", createdAt: NOW - DAY }),
      base({ id: "prop_twice", type: "preference", title: "Seen in two sessions", seen: [{ rootID: "root_b", at: NOW - 2 * DAY }, { rootID: "root_b", at: NOW - DAY }] }),
      base({ id: "prop_skill", type: "skill", title: "A skill", body: "## Steps\n1. do it", createdAt: NOW - 9 * DAY }),
      base({ id: "prop_done", title: "Already applied", status: "applied" }),
      base({ id: "prop_queued", title: "Still with the librarian", status: "queued" }),
      base({ id: "prop_no", title: "Rejected one", status: "rejected" }),
    ])
    const h = learnHandlers({ dir: () => dir, decider: () => undefined })
    const reply = await h["learn.list"]!({})
    const ids = (reply.items as { id: string }[]).map((item) => item.id)
    check("only staged proposals are listed", reply.total === 3 && ids.length === 3, reply)
    check("ranked: skills first, then most sessions, then the most recent", JSON.stringify(ids) === JSON.stringify(["prop_skill", "prop_twice", "prop_once"]), ids)
    const twice = (reply.items as Record<string, any>[])[1]!
    check("mapped: type, title, body, action", twice.type === "preference" && twice.title === "Seen in two sessions" && twice.body === "Body text." && twice.action === "create", twice)
    check(
      "mapped: sightings carry count, sessions, first and last",
      JSON.stringify(twice.sightings) === JSON.stringify({ count: 3, sessions: 2, first: NOW - 5 * DAY, last: NOW - DAY }),
      twice.sightings,
    )
    check("bad input answers bad-input", (await h["learn.list"]!(null)).code === "bad-input")
    const empty = await learnHandlers({ dir: () => freshDir(), decider: () => undefined })["learn.list"]!({})
    check("no store: an empty list, not an error", Array.isArray(empty.items) && (empty.items as unknown[]).length === 0 && empty.total === 0 && empty.error === undefined, empty)
  }

  console.log("\n## learn.decide: only through the controller")
  {
    const dir = freshDir()
    S.addProposals(dir, [base({ id: "prop_a1", title: "To approve" }), base({ id: "prop_r1", title: "To reject" })])
    const before = readFileSync(join(dir, "proposals.json"), "utf8")
    const calls: [string, string[], string | undefined][] = []
    const decider = {
      approve: async (ids: string[], sessionID?: string) => {
        calls.push(["approve", [...ids], sessionID])
        for (const id of ids) S.patchProposal(dir, id, { status: "applied" })
        return "applied: To approve"
      },
      reject: async (ids: string[], sessionID?: string) => {
        calls.push(["reject", [...ids], sessionID])
        for (const id of ids) S.patchProposal(dir, id, { status: "rejected" })
        return "rejected: To reject"
      },
    }
    const off = learnHandlers({ dir: () => dir, decider: () => undefined })
    const noController = await off["learn.decide"]!({ id: "prop_a1", decision: "approve" })
    check("no controller: learn-off, and the store is untouched", noController.code === "learn-off" && readFileSync(join(dir, "proposals.json"), "utf8") === before, noController)
    const h = learnHandlers({ dir: () => dir, decider: () => decider })
    check("a bad id never reaches the controller", (await h["learn.decide"]!({ id: "../x", decision: "approve" })).code === "bad-input" && calls.length === 0)
    check("a bad decision never reaches the controller", (await h["learn.decide"]!({ id: "prop_a1", decision: "apply" })).code === "bad-input" && calls.length === 0)
    const approved = await h["learn.decide"]!({ id: "prop_a1", decision: "approve", sessionID: "ses_1" })
    check("approve goes to the controller's approve, with the window's session", JSON.stringify(calls[0]) === JSON.stringify(["approve", ["prop_a1"], "ses_1"]), calls)
    check("approve answers the status after it and the controller's words", approved.status === "applied" && approved.text === "applied: To approve", approved)
    const rejected = await h["learn.decide"]!({ id: "prop_r1", decision: "reject" })
    check("reject goes to the controller's reject", calls[1]?.[0] === "reject" && JSON.stringify(calls[1]?.[1]) === JSON.stringify(["prop_r1"]) && calls[1]?.[2] === undefined, calls)
    check("reject answers rejected", rejected.status === "rejected", rejected)
  }

  console.log("\n## learn.decide with the real learn controller")
  {
    const dir = freshDir()
    S.addProposals(dir, [base({ id: "prop_c1", title: "Lesson for the controller" }), base({ id: "prop_c2", title: "Lesson to drop" })])
    const notes: [string, string][] = []
    const controller = L.createLearnController({
      settings: { enabled: true, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12 },
      dir,
      now: () => NOW,
      notify: async (sid: string, text: string) => {
        notes.push([sid, text])
      },
      reloadSkills: async () => undefined,
      redact: (text: string) => text,
      redactActive: true,
      wiki: { dir: join(dir, "wiki"), apply: false },
      requests: new Map(),
      timers: new Map(),
    } as never)
    const remove = B.addLearnDecider({ approve: (ids: string[]) => controller.approve("", ids), reject: (ids: string[]) => controller.reject("", ids) }, { directory: "/proj" })
    const h = learnHandlers({ dir: () => dir })
    const approved = await h["learn.decide"]!({ id: "prop_c1", decision: "approve" })
    check("approve through the registered controller: delivered to its origin session", approved.status === "delegated" && notes.length === 1 && notes[0]![0] === "root_a", { approved, notes })
    const rejected = await h["learn.decide"]!({ id: "prop_c2", decision: "reject" })
    check("reject through the registered controller", rejected.status === "rejected" && S.readProposals(dir).find((p: { id: string }) => p.id === "prop_c2")?.status === "rejected", rejected)
    remove()
    check("its teardown removes it: none left", B.getLearnDecider() === undefined)
  }

  console.log("\n## Several plugin instances: one decider each, a registry")
  {
    const dir = freshDir()
    S.addProposals(dir, [
      base({ id: "prop_m1", title: "First decision" }),
      base({ id: "prop_m2", title: "Second decision" }),
      base({ id: "prop_m3", title: "Third decision" }),
      base({ id: "prop_ps", type: "skill", title: "Project skill", projectId: "proj_b" }),
    ])
    const used: string[] = []
    const deciderOf = (name: string) => ({
      approve: async (ids: string[]) => {
        used.push(`${name}:approve`)
        for (const id of ids) S.patchProposal(dir, id, { status: "applied" })
        return `${name} approved`
      },
      reject: async (ids: string[]) => {
        used.push(`${name}:reject`)
        for (const id of ids) S.patchProposal(dir, id, { status: "rejected" })
        return `${name} rejected`
      },
    })
    const removeA = B.addLearnDecider(deciderOf("A"), { directory: "/a", projectId: "proj_a" })
    const removeB = B.addLearnDecider(deciderOf("B"), { directory: "/b", projectId: "proj_b" })
    const h = learnHandlers({ dir: () => dir, directory: () => "/a" })
    const own = await h["learn.decide"]!({ id: "prop_m1", decision: "reject" })
    check("the instance of the window's directory decides", own.status === "rejected" && used.at(-1) === "A:reject", { own, used })
    const skill = await h["learn.decide"]!({ id: "prop_ps", decision: "approve" })
    check("a project skill goes to the instance of its own project", skill.status === "applied" && used.at(-1) === "B:approve", { skill, used })
    removeA()
    removeA()
    const after = await h["learn.decide"]!({ id: "prop_m2", decision: "reject" })
    check("the first instance closes: decide still works through the other", after.status === "rejected" && used.at(-1) === "B:reject", { after, used })
    removeB()
    const none = await h["learn.decide"]!({ id: "prop_m3", decision: "approve" })
    check("the last one closes: learn-off, the store untouched", none.code === "learn-off" && S.readProposals(dir).find((p: { id: string }) => p.id === "prop_m3")?.status === "staged", none)
    check("a teardown run twice removed nothing else", B.getLearnDecider() === undefined)
  }

  console.log("\n## Reviewers: the same registry shape")
  {
    const calls: string[] = []
    const removeA = B.addLearnReviewer(async () => (calls.push("A"), true), { directory: "/a" })
    const removeB = B.addLearnReviewer(async () => (calls.push("B"), true), { directory: "/b" })
    await B.getLearnReviewerFor()?.({ rootID: "r", label: "l", text: "t" })
    check("any live reviewer: the newest", calls.at(-1) === "B", calls)
    await B.getLearnReviewerFor({ directory: "/a" })?.({ rootID: "r", label: "l", text: "t" })
    check("the reviewer of a directory when asked", calls.at(-1) === "A", calls)
    removeB()
    await B.getLearnReviewerFor()?.({ rootID: "r", label: "l", text: "t" })
    check("the newest closes: the other still reviews", calls.at(-1) === "A", calls)
    removeA()
    check("the last closes: no reviewer", B.getLearnReviewerFor() === undefined)
  }

  console.log("\n## learn.pending: one announcement per pass that adds pending items, counts only")
  {
    const dir = freshDir()
    // Two earlier occurrences in two other sessions: a third one lets the skill through the gate.
    S.addProposals(dir, [
      base({ id: "prop_old1", rootID: "root_x", title: "Release checklist for apex", status: "applied", createdAt: NOW - 3 * DAY }),
      base({ id: "prop_old2", rootID: "root_y", title: "Release checklist for apex", status: "applied", createdAt: NOW - 2 * DAY }),
      base({ id: "prop_wait", title: "Something already waiting" }),
    ])
    const announced: Record<string, unknown>[] = []
    const requests = new Map<string, unknown>()
    requests.set("learn_req1", { rootID: "root_c", at: NOW, delta: "[user] hola" })
    requests.set("learn_req2", { rootID: "root_c", at: NOW, delta: "[user] hola" })
    const controller = L.createLearnController({
      settings: { enabled: true, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12, autoApply: "off" },
      dir,
      now: () => NOW,
      notify: async () => undefined,
      reloadSkills: async () => undefined,
      redact: (text: string) => text,
      redactActive: true,
      isLibrarian: (sid: string) => sid === "lib_1",
      wiki: { dir: join(dir, "wiki"), apply: false },
      requests,
      timers: new Map(),
      announce: (counts: Record<string, unknown>) => announced.push(counts),
    } as never)
    const reply = await controller.learn("lib_1", {
      requestID: "learn_req1",
      items: [
        { type: "lesson", title: "Secret plan title", body: "PRIVATE BODY", evidence: "«private quote»", action: "create", target: "log" },
        { type: "skill", title: "Release checklist for apex", body: "## Steps\nPRIVATE SKILL", evidence: "«checklist again»", action: "create" },
      ],
    })
    check("one announcement for the pass", announced.length === 1, { reply, announced })
    const event = announced[0] ?? {}
    check("it carries exactly added, skills, pending and an id", JSON.stringify(Object.keys(event).sort()) === JSON.stringify(["added", "id", "pending", "skills"]), event)
    check("counts: 2 new, 1 skill, 3 pending in all", event.added === 2 && event.skills === 1 && event.pending === 3, event)
    const text = JSON.stringify(event)
    check("no title, body or evidence in it", !/Secret|PRIVATE|private|checklist/i.test(text), text)
    const discard = await controller.learn("lib_1", { requestID: "learn_req2", items: [{ type: "lesson", title: "Nothing new here", body: "x", evidence: "«x»", action: "discard" }] })
    check("a pass that adds nothing pending announces nothing", announced.length === 1, discard)
  }

  console.log("\n## The announcement reaches the GUI emitters as learn.pending")
  {
    const sent: [string, Record<string, unknown>][] = []
    const clear = setWorkbenchSinks((name: string, data: Record<string, unknown>) => sent.push([name, data]), "/proj")
    B.announceLearnPending({ added: 2, skills: 1, pending: 5, id: "a1", title: "must not travel" } as never)
    check("one learn.pending event", sent.length === 1 && sent[0]![0] === "learn.pending", sent)
    check("with the four fields only", JSON.stringify(sent[0]?.[1]) === JSON.stringify({ added: 2, skills: 1, pending: 5, id: "a1" }), sent[0]?.[1])
    clear()
    B.announceLearnPending({ added: 1, skills: 0, pending: 1, id: "a2" })
    check("no emitter left: nothing is sent", sent.length === 1)
  }

  console.log("\n## rpc-ui declares the methods and the event")
  {
    const def = UI_RPC_DEFINITION as { methods: Record<string, unknown>; events: Record<string, { schema: { required?: string[]; additionalProperties?: boolean } }> }
    check("learn.list and learn.decide are declared", "learn.list" in def.methods && "learn.decide" in def.methods)
    const schema = def.events["learn.pending"]?.schema
    check("learn.pending: counts required, nothing else allowed", JSON.stringify(schema?.required) === JSON.stringify(["added", "skills", "pending", "id"]) && schema?.additionalProperties === false, schema)
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)