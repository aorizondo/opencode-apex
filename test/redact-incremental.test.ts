/**
 * core/redact-incremental.ts: the per-session watermark. Whatever happens (first pass, restart, revert, compaction, a
 * message promoted late, a new secret, a changed detector set), what is sent must equal what the full engine would send:
 * the watermark only saves work, never protection. Invented secrets only.
 * Run: bun test/redact-incremental.test.ts
 */
import { createRedactEngine } from "../core/redact.js"
import { createCredStore } from "../core/cred.js"
import { createIncrementalRedactor, groupsOf, sizeOf, type Persisted } from "../core/redact-incremental.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 400)}`}`)
  }
}

const KEY = Buffer.alloc(32, 3)
const store = createCredStore({ key: KEY, minLength: 6 })
const S1 = "Alpha-invented-secret-1111"
const S2 = "Bravo-invented-secret-2222"
const S3 = "Charlie-invented-secret-3333"
store.setEntry({ name: "one", username: "u", password: S1, fields: {}, protectedFields: [] })

const engine = createRedactEngine({ patterns: () => store.patterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict", cache: true })
const oracleEngine = createRedactEngine({ patterns: () => store.patterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })

const disk = new Map<string, Persisted>()
const mk = (sig = "sig-A") =>
  createIncrementalRedactor({
    engine,
    exactPatterns: () => store.patterns(),
    genericSignature: sig,
    key: KEY,
    saveEveryMs: 0,
    sliceMs: 1,
    store: { load: async (id) => disk.get(id), save: (id, s) => void disk.set(id, s) },
  })

let seq = 0
const id = () => `msg_${String(++seq).padStart(6, "0")}`
const user = (text: string, mid = id()) => ({ id: mid, role: "user", content: text })
const assistant = (text: string, mid = id()) => ({ id: mid, role: "assistant", content: [{ type: "text", text }] })
const toolResult = (text: string) => ({ role: "tool", content: [{ type: "tool-result", result: text }] })
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const oracle = (messages: unknown[]) => oracleEngine.redactValue(messages, "oracle") as unknown[]
const clean = (messages: unknown) => !JSON.stringify(messages).match(/Alpha-invented|Bravo-invented|Charlie-invented/)

console.log("groups and sizes")
{
  const msgs = [{ role: "system", content: "s" }, user("a"), assistant("b"), toolResult("c"), toolResult("d"), user("e")]
  const groups = groupsOf(msgs)
  check("a leading id-less message is its own unkeyed group; a tool result joins the message before it", groups.length === 4 && groups[0]!.id === null && groups[2]!.to - groups[2]!.from === 3, groups)
  check("sizes count string lengths, not bytes of binary data", sizeOf({ a: "xxxx", b: new Uint8Array(1000) }) === sizeOf({ a: "xxxx", b: new Uint8Array(5) }))
}

console.log("first pass, then incremental")
{
  disk.clear()
  const inc = mk()
  const history: any[] = []
  for (let i = 0; i < 12; i++) history.push(user(`question ${i}`), assistant(`answer ${i}`), toolResult(i === 3 ? `old output with ${S1} inside` : `output ${i}`))
  const first = await inc.step("s1", history)
  check("no mark yet: the existing path protects the step", first.mode === "full" && same(first.messages, oracle(history)) && clean(first.messages))
  await inc.settled("s1")
  const st = inc.stateOf("s1")!
  check("the background pass made a mark and found the group that holds a secret", st.complete && st.mark !== null && st.dirty.length === 1, st)
  check("the watermark was saved: ids and fingerprints, never text", (() => { const p = disk.get("s1"); return !!p && !JSON.stringify(p).includes(S1) && !JSON.stringify(p).includes("old output") })(), disk.get("s1"))
  const next = [...history, user("new question"), assistant("new answer"), toolResult(`fresh ${S1}`)]
  const second = await inc.step("s1", next)
  check("incremental: same bytes as the full engine, clean", second.mode === "incremental" && same(second.messages, oracle(next)) && clean(second.messages))
  check("most of the history was not scanned again", second.settled > 25 && second.scanned < 12, { scanned: second.scanned, settled: second.settled })
  check("a dirty settled group is redacted on every step", clean(second.messages) && JSON.stringify(second.messages).includes("[SECRET:"))
}

console.log("restart: the persisted mark is trusted, new secrets still get their pass")
{
  const history: any[] = []
  for (let i = 0; i < 10; i++) history.push(user(`q ${i}`), assistant(`a ${i}`), toolResult(i === 2 ? `legacy ${S1}` : `o ${i}`))
  disk.clear()
  const a = mk()
  await a.step("s2", history)
  await a.settled("s2")
  const b = mk() // a new process: nothing in memory, the mark on "disk"
  const r = await b.step("s2", history)
  check("after a restart the stored mark skips the settled groups", r.mode === "incremental" && r.settled > 15 && same(r.messages, oracle(history)) && clean(r.messages), { mode: r.mode, settled: r.settled })
  // A secret the stored mark never saw, sitting in a settled group:
  const a2 = mk()
  const withS2 = history.map((m: any, i: number) => (i === 7 ? { ...m, content: [{ type: "tool-result", result: `buried ${S2}` }] } : m))
  await a2.step("s2", withS2)
  await a2.settled("s2")
  await a2.step("s2", withS2)
  store.setEntry({ name: "two", username: "u", password: S2, fields: {}, protectedFields: [] })
  const c = mk()
  const d = await c.step("s2", withS2)
  check("a new exact secret: one pass over the settled groups finds it before the step is sent", same(d.messages, oracle(withS2)) && clean(d.messages), d.messages)
  check("and it is remembered as known, the group that holds it is dirty", c.stateOf("s2")!.known >= 2 && c.stateOf("s2")!.dirty.length >= 1, c.stateOf("s2"))
}

console.log("revert, compaction, late ids, growth")
{
  disk.clear()
  const inc = mk()
  const history: any[] = []
  for (let i = 0; i < 10; i++) history.push(user(`q ${i}`), assistant(`a ${i}`), toolResult(`o ${i}`))
  await inc.step("s3", history)
  await inc.settled("s3")
  const mark0 = inc.stateOf("s3")!.mark!
  const reverted = history.slice(0, 12)
  const r1 = await inc.step("s3", reverted)
  check("a revert: still equal to the full engine", same(r1.messages, oracle(reverted)))
  check("the mark moved back with the history", inc.stateOf("s3")!.mark! < mark0, { before: mark0, after: inc.stateOf("s3")!.mark })
  // After the revert, new messages (higher ids) with a secret, and one promoted late with a low id.
  const late = user(`queued ${S1}`, "msg_000001a")
  const regrown = [...reverted, assistant("later"), late, toolResult("after late"), user("end")]
  const r2 = await inc.step("s3", regrown)
  check("a message promoted late (id below the highest so far) is scanned", same(r2.messages, oracle(regrown)) && clean(r2.messages))
  // Compaction: a summary with a NEW (higher) id first, then kept recent groups with old ids.
  const summary = { id: id(), role: "user", content: `summary mentions ${S1}` }
  const compacted = [summary, ...regrown.slice(-6)]
  const r3 = await inc.step("s3", compacted)
  check("compaction: the new summary and the kept groups are still protected", same(r3.messages, oracle(compacted)) && clean(r3.messages))
  // A settled group that GROWS in the same process is rescanned (size guard).
  const base: any[] = []
  for (let i = 0; i < 8; i++) base.push(user(`q${i}`), assistant(`a${i}`))
  const inc2 = mk()
  await inc2.step("s4", base)
  await inc2.settled("s4")
  await inc2.step("s4", base)
  const grown = base.map((m, i) => (i === 3 ? { ...m, content: [{ type: "text", text: `a1 grew ${S1}` }] } : m))
  const r4 = await inc2.step("s4", grown)
  check("a settled group that changed size is scanned again", same(r4.messages, oracle(grown)) && clean(r4.messages))
}

console.log("undoing a compaction brings back old groups")
{
  disk.clear()
  const history: any[] = []
  for (let i = 0; i < 12; i++) history.push(user(`q ${i}`), assistant(`a ${i}`), toolResult(i === 1 ? `legacy ${S1}` : `o ${i}`))
  const recent = history.slice(-15)
  const inc = mk()
  await inc.step("s6", history)
  await inc.settled("s6")
  await inc.step("s6", recent)
  const back = await inc.step("s6", history)
  check("same process: the old group with a secret is masked again", same(back.messages, oracle(history)) && clean(back.messages))
  // First seen already compacted, then undone after a restart: the mark never covered the old groups.
  disk.clear()
  const seen = mk()
  await seen.step("s7", recent)
  await seen.settled("s7")
  const restarted = mk()
  const undone = await restarted.step("s7", history)
  check("after a restart: the mark is not trusted for groups it never covered", undone.mode === "full" && clean(undone.messages), undone.mode)
}

console.log("a changed generic detector set resets the session")
{
  disk.clear()
  const history: any[] = []
  for (let i = 0; i < 8; i++) history.push(user(`q ${i}`), assistant(`a ${i}`))
  const a = mk("sig-A")
  await a.step("s5", history)
  await a.settled("s5")
  const b = mk("sig-B")
  const r = await b.step("s5", history)
  check("another signature: back to the full path, no mark trusted", r.mode === "full" && same(r.messages, oracle(history)))
  await b.settled("s5")
  check("and a new mark is made in the background", b.stateOf("s5")!.complete)
}

console.log("randomised: the output always equals the full engine's")
{
  let rng = 12345
  const rand = (n: number) => ((rng = (rng * 1103515245 + 12345) & 0x7fffffff), rng % n)
  const secrets = [S1, S2, S3]
  let mismatches = 0
  let steps = 0
  for (let run = 0; run < 25; run++) {
    disk.clear()
    let inc = mk()
    const history: any[] = []
    for (let step = 0; step < 14; step++) {
      const kind = rand(7)
      const text = (rand(4) === 0 ? `has ${secrets[rand(3)]} here ` : "plain text ") + "x".repeat(rand(200))
      if (kind <= 2) history.push(user(text))
      else if (kind <= 4) history.push(assistant(text), toolResult(rand(3) === 0 ? text : "ok"))
      else if (kind === 5 && history.length > 4) history.length -= rand(4) + 1 // revert
      else if (kind === 6 && rand(3) === 0) store.setEntry({ name: `extra${rand(3)}`, username: "u", password: secrets[rand(3)]!, fields: {}, protectedFields: [] })
      if (rand(5) === 0) inc = mk() // a restart
      const out = await inc.step("rnd", history)
      steps++
      if (!same(out.messages, oracle(history))) mismatches++
      if (rand(3) === 0) await inc.settled("rnd")
    }
  }
  check(`${steps} steps over 25 random sessions: no difference from the full engine`, mismatches === 0, { mismatches })
}

console.log("wired into the module (redact.ts)")
{
  const { Effect } = await import("effect")
  const { register, createDefaultRedactConfig } = await import("../redact.js")
  const stored = new Map<string, unknown>()
  const hooks: Record<string, any> = {}
  const ctx: any = {
    storage: { get: (k: string) => Effect.succeed(stored.get(k)), set: (k: string, v: unknown) => Effect.sync(() => void stored.set(k, v)) },
    session: { hook: (n: string, cb: any) => Effect.sync(() => void (hooks[`session.${n}`] = cb)) },
    tool: { hook: (n: string, cb: any) => Effect.sync(() => void (hooks[`tool.${n}`] = cb)) },
  }
  const base = { ...createDefaultRedactConfig(), key: "hex:" + "09".repeat(32) }
  await Effect.runPromise(Effect.scoped(register(ctx, { ...base, source: { enabled: true, incremental: true } }) as any))
  const history: any[] = []
  for (let i = 0; i < 8; i++) history.push(user(`q ${i}`), assistant(`a ${i}`), toolResult(`o ${i} sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF`))
  const event: any = { sessionID: "ses_wired", system: [{ type: "text", text: "s" }], messages: history, tools: {} }
  await Effect.runPromise(hooks["session.context"](event))
  check("the context hook still masks (existing path on the first step)", !JSON.stringify(event.messages).includes("sk-ant-api03-abcdef"))
  await new Promise((r) => setTimeout(r, 300))
  const persisted = stored.get("apex:redact:wm:ses_wired") as any
  check("the watermark reached plugin storage after the background pass, without text", !!persisted && persisted.v === 1 && typeof persisted.mark === "string" && !JSON.stringify(persisted).includes("sk-ant"), persisted)
  const event2: any = { sessionID: "ses_wired", system: [], messages: [...history, user("next")], tools: {} }
  await Effect.runPromise(hooks["session.context"](event2))
  check("the second request is masked too", !JSON.stringify(event2.messages).includes("sk-ant-api03-abcdef"))
  const off: Record<string, any> = {}
  const ctxOff: any = { ...ctx, session: { hook: (n: string, cb: any) => Effect.sync(() => void (off[`session.${n}`] = cb)) } }
  await Effect.runPromise(Effect.scoped(register(ctxOff, { ...base, source: { enabled: true, incremental: false } }) as any))
  const eventOff: any = { sessionID: "ses_off", system: [], messages: history, tools: {} }
  await Effect.runPromise(off["session.context"](eventOff))
  check("incremental off: the 2.4.13 path, nothing written to storage", !JSON.stringify(eventOff.messages).includes("sk-ant-api03-abcdef") && !stored.has("apex:redact:wm:ses_off"))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
