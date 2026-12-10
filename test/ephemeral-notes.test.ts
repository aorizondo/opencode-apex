/**
 * Ephemeral wake notes (core/ephemeral-notes.ts): an idle wake note and its turn leave the model
 * context once the turn is over; in-flight, next-turn and real-work turns stay; the prefix is untouched.
 * Run: bun test/ephemeral-notes.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const EN = await import(`${APEX}/core/ephemeral-notes.ts`)
const AP = await import(`${APEX}/core/apex-prompts.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const MEMORY = ["hindsight_*", "*memory*", "*ingest*", "*notes*", "*wiki*"]

const text = (value: string) => [{ type: "text", text: value }]
const person = (value: string) => ({ role: "user", content: text(value) })
const note = (value: string) => ({ role: "user", content: text(value), metadata: { [AP.APEX_EPHEMERAL_META]: true } })
const nextTurn = (value: string) => ({ role: "user", content: text(value), metadata: {} })
const answer = (value: string) => ({ role: "assistant", content: text(value) })
const call = (id: string, name: string) => ({
  role: "assistant",
  content: [{ type: "tool-call", id, name, input: {} }],
})
const result = (id: string, name: string) => ({
  role: "tool",
  content: [{ type: "tool-result", id, name, result: { type: "text", value: "ok" } }],
})

/** Runs the filter on a copy; returns the kept messages and the count removed. */
function run(messages: any[], tools: string[] = MEMORY) {
  const copy = [...messages]
  const removed = EN.dropEphemeralTurns(copy, tools)
  return { out: copy, removed }
}

const same = (a: any[], b: any[]) => a.length === b.length && a.every((m, i) => m === b[i])

console.log("ephemeral notes")

{
  const p1 = person("guarda X")
  const a1 = answer("hecho")
  const n = note("nota de inactividad")
  const a2 = answer("ok")
  const p2 = person("y ahora Y")
  const { out, removed } = run([p1, a1, n, a2, p2])
  check("idle note + reply stripped after the turn completed", same(out, [p1, a1, p2]) && removed === 2, out.map((m) => m.role))
}

{
  const p1 = person("hola")
  const n = note("nota")
  const a2 = answer("respuesta en curso")
  const { out, removed } = run([p1, n, a2])
  check("in-flight turn (note is the last user message) kept", same(out, [p1, n, a2]) && removed === 0, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const c = call("c1", "hindsight_retain")
  const r = result("c1", "hindsight_retain")
  const { out, removed } = run([p1, n, c, r])
  check("in-flight turn with a memory tool call kept (no reply yet)", same(out, [p1, n, c, r]) && removed === 0, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const a2 = answer("ok")
  const nt = nextTurn("nota de la persona")
  const p2 = person("siguiente")
  const { out, removed } = run([p1, n, a2, nt, p2])
  check("next-turn note (no flag) kept", out.includes(nt) && removed === 2, out.length)
}

{
  const p1 = person("hola")
  const a1 = answer("hecho")
  const p2 = person("siguiente")
  const a2 = answer("ok")
  const before = [p1, a1, p2, a2]
  const { out, removed } = run(before)
  check("no ephemeral note: unchanged (1.6.0 messages)", removed === 0 && same(out, before), out.length)
}

{
  const p1 = person("pregunta")
  const a1 = answer("respuesta")
  const n = note("nota")
  const a2 = answer("ok")
  const p2 = person("más")
  const { out } = run([p1, a1, n, a2, p2])
  check("prefix before the note is unchanged (cache)", out[0] === p1 && out[1] === a1, out.length)
}

{
  const n1 = note("nota 1")
  const a1 = answer("ok 1")
  const n2 = note("nota 2")
  const a2 = answer("ok 2")
  const { out, removed } = run([n1, a1, n2, a2])
  check("last note kept while two earlier ones of the same kind are dropped", same(out, [n2, a2]) && removed === 2, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const c = call("c2", "bash")
  const r = result("c2", "bash")
  const a2 = answer("hecho")
  const p2 = person("siguiente")
  const { out, removed } = run([p1, n, c, r, a2, p2])
  check("turn with real (non-memory) work kept", out.includes(n) && removed === 0, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const c = call("c3", "hindsight_retain")
  const r = result("c3", "hindsight_retain")
  const a2 = answer("guardado")
  const p2 = person("siguiente")
  const { out, removed } = run([p1, n, c, r, a2, p2])
  check("turn that only saved memory is stripped with its tool messages", same(out, [p1, p2]) && removed === 4, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const c = call("c4", "hindsight_retain")
  const r = result("c4", "hindsight_retain")
  const a2 = answer("guardado")
  const p2 = person("siguiente")
  const later = result("c4", "hindsight_retain")
  const { out, removed } = run([p1, n, c, r, a2, p2, later])
  check("turn kept when a later message refers to its tool call ID", out.includes(n) && removed === 0, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const c = call("c5", "hindsight_retain")
  const r = result("c5", "hindsight_retain")
  const p2 = person("te escribo a mitad")
  const { out, removed } = run([p1, n, c, r, p2])
  check("turn cut by a person's message before an answer kept", out.includes(n) && removed === 0, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const p2 = person("siguiente")
  const { out, removed } = run([p1, n, p2])
  check("note with no reply (failed or interrupted turn) kept", out.includes(n) && removed === 0, out.length)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const a1 = answer("hecho")
  const p2 = person("siguiente")
  const cases = run([p1, n, a1, p2]).out
  const twice = run(cases).removed
  check("running the filter twice is a no-op", twice === 0, twice)
}

{
  const p1 = person("hola")
  const n = note("nota")
  const c = call("c6", "hindsight_retain")
  const a1 = answer("dicho")
  const p2 = person("siguiente")
  const { out } = run([p1, n, c, a1, p2])
  check("call without its result leaves the turn incomplete: kept", out.includes(n), out.length)
}

console.log("plan recite block (metadata marker)")

{
  const recite = { role: "user", content: text("[apex · plan] goal"), metadata: { [AP.APEX_RECITE_META]: true } }
  const p1 = person("guarda X")
  const n = note("nota de inactividad")
  const a1 = answer("ok")
  const p2 = person("y ahora Y")
  const { out, removed } = run([p1, n, a1, p2, recite])
  check("recite at the tail does not stop a completed note turn from being dropped", same(out, [p1, p2, recite]) && removed === 2, out.map((m) => m.role))
}

{
  const recite = { role: "user", content: text("[apex · plan] goal"), metadata: { [AP.APEX_RECITE_META]: true } }
  const p1 = person("guarda X")
  const n = note("nota de inactividad")
  const a1 = answer("ok")
  const { out, removed } = run([p1, n, a1, recite])
  check("recite after the answer: the note turn is still in flight, kept", same(out, [p1, n, a1, recite]) && removed === 0, out.length)
}

console.log("flag on the notes sent by core/notes.ts")

{
  const N = await import(`${APEX}/core/notes.ts`)
  const { Effect } = await import("effect")
  const calls: any[] = []
  const ctx = {
    session: {
      get: () => Effect.fail(new Error("no model")),
      synthetic: (input: any) => Effect.sync(() => void calls.push(input)),
    },
  } as any
  const SID = "ses_ephemeral"
  N.resetNotesForTest()
  await N.sendNote(ctx, SID, { kind: "memory", text: "guarda X", mode: "idle" })
  await N.flushIdle(SID)
  check("idle wake note carries the ephemeral flag", calls.length === 1 && calls[0].metadata?.[AP.APEX_EPHEMERAL_META] === true, calls)

  calls.length = 0
  await N.sendNote(ctx, SID, { kind: "plan", text: "[apex · plan] 1 step open", mode: "idle", description: "apex · plan" })
  await N.flushIdle(SID)
  check("idle plan note (visible answer asked) is not ephemeral", calls.length === 1 && calls[0].metadata === undefined, calls)

  calls.length = 0
  await N.sendNote(ctx, SID, { kind: "memory", text: "guarda P", mode: "idle" })
  await N.sendNote(ctx, SID, { kind: "plan", text: "[apex · plan] 1 step open", mode: "idle", description: "apex · plan" })
  await N.flushIdle(SID)
  check("idle batch with a plan note is not ephemeral", calls.length === 1 && calls[0].metadata === undefined, calls)

  calls.length = 0
  await N.sendNote(ctx, SID, { kind: "memory", text: "guarda M", mode: "idle" })
  await N.sendNote(ctx, SID, { kind: "hint", text: "pista H", mode: "idle" })
  await N.flushIdle(SID)
  check("idle batch of memory and hint notes is ephemeral", calls.length === 1 && calls[0].metadata?.[AP.APEX_EPHEMERAL_META] === true, calls)

  calls.length = 0
  await N.sendNote(ctx, SID, { kind: "memory", text: "guarda Y", mode: "next-turn" })
  await N.userTurn(ctx, SID)
  check("next-turn note carries no flag", calls.length === 1 && calls[0].metadata === undefined, calls)

  calls.length = 0
  await N.sendNote(ctx, SID, { kind: "memory", text: "guarda Z", mode: "now", clock: { busy: 1, idle: 2 } })
  check("now-mode note of an idle session (wake suffix) carries the flag", calls[0]?.metadata?.[AP.APEX_EPHEMERAL_META] === true, calls)

  calls.length = 0
  await N.sendNote(ctx, SID, { kind: "memory", text: "guarda W", mode: "now", clock: { busy: 3, idle: 2 } })
  check("now-mode note sent mid-task keeps its turn (no flag)", calls.length === 1 && calls[0].metadata === undefined, calls)
  N.resetNotesForTest()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
