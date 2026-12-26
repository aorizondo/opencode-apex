/**
 * idle-compact "hold" mode: the held summary, every state it can be in, the order of the compaction and the person's message,
 * and that nothing after the boundary is lost. The compactor runs against fakes (clock, timers, session, messages, copy).
 * Run: bun test/idle-compact-hold.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const S = await import(`${APEX}/core/hold-summary.ts`)
const { createHoldCompactor } = await import(`${APEX}/core/hold-compactor.ts`)
const F = await import(`${APEX}/core/summary-fork.ts`)
const { apexConfigSchema, keepTwoFourMeaning } = await import(`${APEX}/core/config.ts`)
const { contextTokensOf } = await import(`${APEX}/idle-compact.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0))
}
const resetCell = () => void delete (globalThis as Record<symbol, unknown>)[Symbol.for("apex.idle-compact.hold.v1")]

// ---------------------------------------------------------------------------
// Messages and a session
// ---------------------------------------------------------------------------

const MODEL = { providerID: "anthropic", id: "claude", variant: "high" }
const user = (id: string) => ({ id, type: "user", text: `request ${id}` })
const idleMark = (id: string) => ({ id, type: "idle", outcome: "succeeded" })
const assistant = (id: string, cacheRead = 120_000, model: any = MODEL) => ({
  id,
  type: "assistant",
  model,
  content: [{ type: "text", text: "done" }],
  tokens: { input: 1000, output: 500, reasoning: 0, cache: { read: cacheRead, write: 3000 } },
})
const compaction = (id: string, status: string) => ({ id, type: "compaction", status, reason: "auto", summary: status === "completed" ? "## Objective\nold" : "" })
const history = (): any[] => [user("m1"), assistant("m2"), user("m3"), assistant("m4"), user("m5"), assistant("m6"), idleMark("m7")]

const SUMMARY = `## Objective
- Ship the idle compaction hold mode.

## Requirements
- Never lose what the person said after the boundary.

## Decisions
- The summary is prepared in a copy of the session.

## Work State
### Completed
- Design.
### Active
- Tests.
### Blocked
- (none)

## Next Move
1. Run the gate.

## Relevant Files
- \`core/hold-compactor.ts\`: the orchestrator

## Important Context
- (none)`

const HOUR = 3_600_000
const IDLE_AT = 1_000_000

const world = (over: any = {}) => {
  resetCell()
  let t = IDLE_AT + 5000
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const logs: string[] = []
  const stats: Record<string, number> = {}
  const calls: string[] = []
  const sessions: Record<string, any> = {
    ses_a: { time: { idle: IDLE_AT }, model: MODEL, ...(over.session ?? {}) },
    ...(over.sessions ?? {}),
  }
  const messages: Record<string, any[]> = { ses_a: history(), ...(over.messages ?? {}) }
  const state = { flag: "off", pending: undefined as string | undefined, helper: false, redact: true, model: { cacheTtl: "1h" } as any }
  Object.assign(state, over.state ?? {})
  const summaries: any[] = []
  const deps: any = {
    config: { minTokens: 100_000, applyOn: "resume", maxPerDay: 6, ...(over.config ?? {}) },
    now: () => t,
    setTimer: (fn: () => void, ms: number) => (timers.set(++seq, { at: t + ms, fn }), seq),
    clearTimer: (h: number) => void timers.delete(h),
    log: (line: string) => void logs.push(line),
    getSession: async (id: string) => sessions[id] ?? null,
    messages: async (id: string) => messages[id] ?? [],
    tokensOf: contextTokensOf,
    modelInfo: async () => state.model,
    hostFlag: async () => state.flag,
    pending: async () => {
      if (over.pendingThrows) throw new Error("jobs unreadable")
      return state.pending
    },
    isHelper: async () => state.helper,
    summarize: async (id: string, prompt: string, ms: number) => {
      calls.push("summarize")
      summaries.push({ id, prompt, ms })
      if (over.summarize) return over.summarize({ id, prompt, ms, messages })
      return { ok: true, text: SUMMARY, spent: { input: 2000, output: 700, cacheRead: 120_000, cacheWrite: 0 } }
    },
    redact: (text: string) => (state.redact ? text.replace(/sk-[A-Za-z0-9]+/g, "[redacted]") : undefined),
    compact: async (id: string) => {
      calls.push("compact")
      if (over.compactThrows) throw new Error("boom")
    },
    stat: (key: string, n = 1) => void (stats[key] = (stats[key] ?? 0) + n),
    ...(over.deps ?? {}),
  }
  const hold = createHoldCompactor(deps)
  const advance = async (ms: number) => {
    t += ms
    for (const [h, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (timer.at <= t) (timers.delete(h), timer.fn())
    await settle()
  }
  return { hold, advance, logs, stats, calls, sessions, messages, state, summaries, now: () => t, setNow: (v: number) => (t = v), timers, deps }
}

/** A world where the summary is prepared and held (the cache life is 1 h, idle since IDLE_AT). */
const held = async (over: any = {}) => {
  const w = world(over)
  w.hold.arm("ses_a")
  await settle()
  await w.advance(0.9 * HOUR)
  return w
}

// ---------------------------------------------------------------------------
console.log("\n1. Pure: prompt, summary text, cache life, flag")
{
  const first = S.buildSummaryPrompt(false)
  check("first prompt asks for a summary with OpenCode's template", first.startsWith("You MUST summarize the conversation above") && first.includes("## Objective") && first.includes("Do not continue the task or call tools."))
  const update = S.buildSummaryPrompt(true, true)
  check("update prompt (history starts with a compaction) and legacy rewrite", update.startsWith("Update the existing checkpoint") && update.includes("earlier format"))
  check("previousCompactionOf", JSON.stringify(S.previousCompactionOf([compaction("c1", "completed")])) === '{"update":true,"legacy":false}' && S.previousCompactionOf([compaction("c1", "completed")]).update && !S.previousCompactionOf(history()).update)
  check("legacy summary detected", S.previousCompactionOf([{ ...compaction("c1", "completed"), summary: "## Additional Context\nx" }]).legacy)

  check("a real summary has no problem", S.summaryProblem(SUMMARY, 100_000) === undefined)
  check("empty reply is a problem", S.summaryProblem("   ", 100_000) === "empty reply")
  check("much too short is a problem", /much too short/.test(S.summaryProblem("## Objective\n- x", 100_000) ?? ""))
  check("long prose without the template is not a summary", /not a summary/.test(S.summaryProblem("word ".repeat(200), 100_000) ?? ""))
  check("a 'summary' longer than half the history is not one", /longer than half/.test(S.summaryProblem(SUMMARY, 100) ?? ""))

  check("parseTtl", S.parseTtl("5m") === 300_000 && S.parseTtl("1h") === 3_600_000 && S.parseTtl("24h") === 86_400_000 && S.parseTtl("soon") === undefined && S.parseTtl(undefined) === undefined)
  check("cache life: config wins", S.resolveCacheLife({ override: 45, modelTtl: "5m" }).ms === 45 * 60_000 && S.resolveCacheLife({ override: 45, modelTtl: "5m" }).source === "config")
  check("cache life: model next", S.resolveCacheLife({ modelTtl: "1h" }).source === "model" && S.resolveCacheLife({ modelTtl: "5m" }).ms === 300_000)
  check("cache life: unknown assumes 60 min (the long side, on purpose)", S.resolveCacheLife({}).ms === 60 * 60_000 && S.resolveCacheLife({}).source === "default")

  check("flag: env on", S.idleCompactionFlag("artifacts,idle_compaction", undefined) === "on")
  check("flag: env off beats config", S.idleCompactionFlag("-idle_compaction", [{ type: "document", info: { experimental: { idle_compaction: true } } }]) === "off")
  check("flag: config document on", S.idleCompactionFlag(undefined, [{ type: "document", info: { experimental: { idle_compaction: true } } }]) === "on")
  check("flag: the last document that sets experimental decides", S.idleCompactionFlag(undefined, [{ type: "document", info: { experimental: { idle_compaction: true } } }, { type: "document", info: { experimental: { todo: true } } }]) === "off")
  check("flag: opt-in only, `all` and all_flags do not turn it on", S.idleCompactionFlag("all", [{ type: "document", info: { experimental: { all_flags: true } } }]) === "off")
  check("flag: envelope {data:[]} accepted", S.idleCompactionFlag(undefined, { data: [] }) === "off")
  check("flag: config unreadable and env silent → unknown", S.idleCompactionFlag(undefined, undefined) === "unknown")
}

// ---------------------------------------------------------------------------
console.log("\n2. Pure: the boundary (coverage) and every way it breaks")
{
  const base = history()
  const covers = S.coverOf(base)
  check("covers the whole history", covers.lastID === "m7" && covers.count === 7)
  check("an empty history, a message without id or a compaction in flight cover nothing", S.coverOf([]) === undefined && S.coverOf([{ type: "user" }]) === undefined && S.coverOf([...base, compaction("c1", "running")]) === undefined)

  const same = S.checkCoverage(covers, base)
  check("unchanged history: ok, nothing to keep verbatim (OpenCode's own keepID stands)", same.ok && same.keepID === undefined && same.tail === 0)

  const withTail = S.checkCoverage(covers, [...base, user("m8"), assistant("m9")])
  check("messages after the boundary: keepID is the first of them", withTail.ok && withTail.keepID === "m8" && withTail.tail === 2)
  const running = S.checkCoverage(covers, [...base, compaction("c1", "running"), user("m8")])
  check("the running compaction marker is not part of the tail", running.ok && running.keepID === "m8" && running.tail === 1)
  const marker = S.checkCoverage(covers, [...base, compaction("c1", "running")])
  check("only the running marker: nothing after the boundary", marker.ok && marker.keepID === undefined)
  check("a failed compaction after the boundary changed nothing", S.checkCoverage(covers, [...base, compaction("c0", "failed"), user("m8")]).ok)

  const no = (name: string, messages: any[]) => {
    const result = S.checkCoverage(covers, messages)
    check(`invalid: ${name}`, !result.ok, result)
  }
  no("a revert removed the end of the history", base.slice(0, 5))
  no("a message before the boundary was edited (other id)", [base[0], { ...base[1], id: "m2b" }, ...base.slice(2)])
  no("a message was inserted before the boundary", [base[0], user("mX"), ...base.slice(1)])
  no("a message before the boundary was removed", [...base.slice(0, 2), ...base.slice(3)])
  no("another compaction completed after the summary", [...base, compaction("c1", "completed"), user("m8")])
  no("the history starts after a compaction (the last covered message is gone)", [compaction("c9", "completed"), user("m8")])
  no("the tail is too long (messages)", [...base, ...Array.from({ length: S.MAX_TAIL_MESSAGES + 1 }, (_, i) => user(`t${i}`))])
  no("the tail is too long (tokens)", [...base, { id: "big", type: "user", text: "x".repeat(S.MAX_TAIL_TOKENS * 4 + 100) }])
  no("a message after the boundary without id", [...base, { type: "user", text: "?" }])
}

// ---------------------------------------------------------------------------
console.log("\n3. Prepared: when, and only when everything checks out")
{
  const w = world()
  w.hold.arm("ses_a")
  await settle()
  check("armed for 90 % of the cache life, nothing yet", w.hold.pending() === 1 && w.calls.length === 0, w.logs)
  await w.advance(0.89 * HOUR)
  check("nothing before 90 %", w.calls.length === 0)
  await w.advance(0.02 * HOUR)
  check("at 90 % the copy writes the summary", w.calls.join() === "summarize", w.logs)
  const h = w.hold.heldOf("ses_a")
  check("held: text, boundary, model, state", h?.text === SUMMARY && h.covers.lastID === "m7" && h.model === "anthropic/claude#high" && h.state === "held")
  check("nothing in the session changed: no compact", !w.calls.includes("compact"))
  check("the prompt is OpenCode's summary prompt", w.summaries[0].prompt.startsWith("You MUST summarize"))
  check("counters: prepared and its tokens", w.stats.prepared === 1 && w.stats.summaryTokens === 122_700, w.stats)
  check("the log says what it cost", w.logs.some((l) => l.includes("summary held") && l.includes("122700 tokens") && l.includes("cache read 120000")), w.logs)
  check("the copy gets at most 4 min and never the safety margin", w.summaries[0].ms <= 4 * 60_000 && w.summaries[0].ms >= 30_000)
  w.hold.arm("ses_a")
  await settle()
  check("one per idle period: a new idle event prepares nothing", w.calls.filter((c) => c === "summarize").length === 1)
}

console.log("\n4. Not prepared (on any doubt, nothing)")
{
  const skip = async (name: string, over: any, why: RegExp) => {
    const w = await held(over)
    check(`${name}: no summary`, w.calls.length === 0 && w.hold.heldOf("ses_a") === undefined, w.calls)
    check(`${name}: the reason is logged`, w.logs.some((l) => why.test(l)), w.logs)
  }
  await skip("subagent", { session: { parentID: "ses_root" } }, /subagent/)
  await skip("archived", { session: { time: { idle: IDLE_AT, archived: 5 } } }, /archived/)
  {
    const w = await held({ session: { time: { idle: IDLE_AT, busy: IDLE_AT + 1 } } })
    for (let i = 0; i < 5; i++) await w.advance(10_000)
    check("busy (its last start is after its last end): looked at a few times, then no summary", w.calls.length === 0 && w.hold.heldOf("ses_a") === undefined, w.calls)
    check("busy: the reason is logged, and no timer is left", w.logs.some((l) => /busy/.test(l)) && w.timers.size === 0, w.logs)
  }
  {
    // Live on 2.6.7: the end of a run is announced before the row says so.
    const w = world({ session: { time: { idle: IDLE_AT - 100_000, busy: IDLE_AT - 5_000 } } })
    w.hold.arm("ses_a")
    await settle()
    const early = w.logs.some((l) => /nothing prepared/.test(l))
    ;(w.sessions as any).ses_a.time = { idle: IDLE_AT, busy: IDLE_AT - 5_000 }
    await w.advance(600)
    check("announced idle before the row is written: it looks again and arms", !early && w.logs.some((l) => /armed/.test(l)), w.logs)
  }
  const finished = await held({ session: { time: { idle: IDLE_AT, busy: IDLE_AT - 60_000 } } })
  check("a session whose busy mark is older than its idle is idle (OpenCode keeps `busy` after a run)", finished.hold.heldOf("ses_a") !== undefined, finished.logs)
  const neverEnded = await held({ session: { time: { idle: undefined, busy: IDLE_AT } } })
  check("a started session with no end yet is busy (and has no idle time to count from)", neverEnded.calls.length === 0)
  await skip("a revert is staged", { session: { revert: { messageID: "m3" } } }, /revert/)
  await skip("helper session", { state: { helper: true } }, /helper/)
  await skip("context under minTokens", { config: { minTokens: 500_000 } }, /< 500000/)
  await skip("no prompt cache used by the last response", { messages: { ses_a: [...history().slice(0, 5), assistant("m6", 0), idleMark("m7")].map((m) => (m.id === "m6" ? { ...m, tokens: { input: 124_000, output: 500, cache: { read: 0, write: 0 } } } : m)) } }, /no prompt cache/)
  await skip("the session switched model after its last response", { session: { model: { providerID: "openai", id: "gpt", variant: undefined } } }, /changed model/)
  const defaultModel = await held({ session: { model: undefined } })
  check("a session with no model of its own uses the model of its last response", defaultModel.hold.heldOf("ses_a")?.model === "anthropic/claude#high")
  await skip("OpenCode's own idle_compaction is on", { state: { flag: "on" } }, /idle_compaction flag is on/)
  await skip("the flag cannot be known", { state: { flag: "unknown" } }, /cannot tell/)
  await skip("native compaction model", { state: { model: { cacheTtl: "1h", native: true } } }, /native/)
  await skip("a subagent, job, shell, permission or form is pending", { state: { pending: "1 running subagent(s) or background job(s)" } }, /pending: 1 running/)
  await skip("pending cannot be read (doubt)", { pendingThrows: true }, /doubt/)
  await skip("cache life under 30 min", { state: { model: { cacheTtl: "5m" } } }, /under 30 min/)
  await skip("cache life from the config under 30 min", { config: { cacheMinutes: 10 } }, /under 30 min/)
  const noCount = await held({ messages: { ses_a: [user("m1"), idleMark("m2")] } })
  check("context not counted: no summary", noCount.calls.length === 0 && noCount.logs.some((l) => /not counted/.test(l)))
  const cold = world()
  cold.setNow(IDLE_AT + HOUR)
  cold.hold.arm("ses_a")
  await settle()
  check("cache already cold when the idle event is seen: nothing prepared", cold.hold.pending() === 0 && cold.logs.some((l) => /already cold/.test(l)))
}

console.log("\n5. Cost guard: daily cap and one per period")
{
  const w = world({ config: { maxPerDay: 2 } })
  for (const id of ["ses_a", "ses_b", "ses_c"]) {
    w.sessions[id] = { time: { idle: IDLE_AT }, model: MODEL }
    w.messages[id] = history()
  }
  for (const id of ["ses_a", "ses_b", "ses_c"]) w.hold.arm(id)
  await settle()
  await w.advance(0.9 * HOUR)
  check("the third summary of the day is refused", w.calls.filter((c) => c === "summarize").length === 2 && w.logs.some((l) => /daily cap of 2/.test(l)), w.logs)
  const z = await held({ config: { maxPerDay: 0 } })
  check("maxSummariesPerDay 0 turns the preparation off", z.calls.length === 0)

  const failing = world({ summarize: () => ({ ok: false, reason: "the copy did not finish in 240 s" }) })
  failing.hold.arm("ses_a")
  await settle()
  await failing.advance(0.9 * HOUR)
  failing.hold.arm("ses_a")
  await settle()
  check("a failed attempt also uses up the period (no retry loop)", failing.calls.length === 1 && failing.hold.heldOf("ses_a") === undefined)
  failing.hold.activity("ses_a")
  failing.hold.arm("ses_a")
  await settle()
  check("the person's next activity opens a new period", failing.hold.pending() === 1)
}

// ---------------------------------------------------------------------------
console.log("\n6. The reply is not a summary: discarded, never applied")
{
  const bad = async (name: string, outcome: any) => {
    const w = await held({ summarize: () => outcome })
    check(`${name}: nothing held`, w.hold.heldOf("ses_a") === undefined)
    check(`${name}: counted and logged with its cost`, w.stats.discarded === 1 && w.logs.some((l) => l.includes("not used")), w.logs)
    check(`${name}: OpenCode's own compaction is left alone`, (await w.hold.provide("ses_a")) === undefined)
  }
  const spent = { input: 10, output: 1, cacheRead: 100, cacheWrite: 0 }
  await bad("empty", { ok: true, text: "", spent })
  await bad("too short", { ok: true, text: "## Objective\n- do it", spent })
  await bad("prose, not the template", { ok: true, text: "I will not do that. ".repeat(40), spent })
  await bad("error of the copy", { ok: false, reason: "the copy's turn failed", spent })
  await bad("tool call instead of text", { ok: false, reason: "the copy called a tool instead of answering in text", spent })
  const noRedact = await held({ state: { redact: false } })
  check("no redaction engine: nothing is held (it would be stored unredacted)", noRedact.hold.heldOf("ses_a") === undefined && noRedact.logs.some((l) => /no redaction engine/.test(l)))
  const leak = await held({ summarize: () => ({ ok: true, text: SUMMARY.replace("Design.", "key sk-abcDEF123456 used"), spent: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }) })
  check("the held text went through the redaction", !leak.hold.heldOf("ses_a").text.includes("sk-abc") && leak.hold.heldOf("ses_a").text.includes("[redacted]"))
  const moved = await held({
    summarize: ({ messages }: any) => {
      messages.ses_a!.push(user("m8"))
      return { ok: true, text: SUMMARY, spent }
    },
  })
  check("messages arrived while it was written: discarded", moved.hold.heldOf("ses_a") === undefined && moved.logs.some((l) => /arrived while it was written|activity while/.test(l)), moved.logs)
}

// ---------------------------------------------------------------------------
console.log("\n7. The person comes back while the cache is warm: discarded, as if nothing happened")
{
  const w = await held()
  check("held at 90 %", w.hold.heldOf("ses_a")?.state === "held")
  w.hold.activity("ses_a")
  check("activity before the cache expires discards it", w.hold.heldOf("ses_a") === undefined && w.stats.discarded === 1)
  check("the log says it was warm and what it cost", w.logs.some((l) => l.includes("still warm") && l.includes("122700 tokens") && l.includes("not used")), w.logs)
  const none = await w.hold.provide("ses_a")
  check("a compaction right after gets nothing from apex", none === undefined)
  check("no compaction was ever requested", !w.calls.includes("compact"))

  const warmPrompt = await held()
  await warmPrompt.hold.onPrompt("ses_a")
  check("a prompt with the cache still warm does nothing (the summary waits for the activity event to discard it)", !warmPrompt.calls.includes("compact") && warmPrompt.hold.heldOf("ses_a")?.state === "held")
  warmPrompt.hold.activity("ses_a")
  check("…and the event that follows discards it", warmPrompt.hold.heldOf("ses_a") === undefined)

  const dumping = await held({ deps: { isDumping: () => true } })
  dumping.hold.activity("ses_a")
  check("apex's own dump is not the person coming back", dumping.hold.heldOf("ses_a")?.state === "held")
}

// ---------------------------------------------------------------------------
console.log("\n8. Cold cache: applied before the message is processed")

/**
 * A model of the order in which OpenCode takes its inbox at a boundary. It is a copy of `plan` in packages/core/src/session/inbox.ts
 * (v2.6.6, 562-580), the function the runner calls at every boundary: steered controls first, a steered compaction ahead of every
 * steered prompt; with no steers, the queue head. It exists to show WHICH ORDER of admissions apex relies on.
 */
const planBoundary = (pending: { type: string; delivery: string }[], reach: "input" | "steer" | "control" = "input") => {
  const isPrompt = (item: any) => item.type === "user"
  const isControl = (item: any) => item.type === "compaction" || item.type === "move"
  const steers = pending.filter((item) => item.delivery === "steer")
  const prompts: any[] = []
  for (const item of steers) {
    if (!isPrompt(item)) break
    prompts.push(item)
  }
  const control = steers.find(isControl)
  if (control && (prompts.length === 0 || control.type === "compaction")) return { tag: "Control", item: control }
  if (prompts.length > 0) return { tag: "Promote", items: prompts }
  const queued = pending.find((item) => item.delivery === "queue")
  if (!queued) return { tag: "Empty" }
  if (isPrompt(queued)) return reach === "input" ? { tag: "Promote", items: [queued] } : { tag: "Parked" }
  return reach === "steer" ? { tag: "Parked" } : { tag: "Control", item: queued }
}

{
  // The hook runs inside `session.prompt`, BEFORE `admission.admit` of the message (packages/core/src/session/prompt.ts 41,
  // session.ts 173-205): whatever the hook admits gets the lower sequence number.
  const inbox: { type: string; delivery: string }[] = []
  const w = await held({ deps: { compact: async () => void inbox.push({ type: "compaction", delivery: "steer" }) } })
  w.setNow(IDLE_AT + HOUR + 1000)
  const userPrompt = async (delivery: string) => {
    await w.hold.onPrompt("ses_a")
    inbox.push({ type: "user", delivery })
  }
  await userPrompt("steer")
  check("the compaction is admitted first, then the message", inbox.map((i) => i.type).join() === "compaction,user", inbox)
  const first = planBoundary(inbox)
  check("OpenCode takes the compaction before it promotes the message (steered message)", first.tag === "Control" && (first as any).item.type === "compaction")
  const after = planBoundary(inbox.filter((i) => i.type !== "compaction"))
  check("and only then the message", after.tag === "Promote")

  const queued: { type: string; delivery: string }[] = []
  const q = await held({ deps: { compact: async () => void queued.push({ type: "compaction", delivery: "steer" }) } })
  q.setNow(IDLE_AT + HOUR + 1000)
  await q.hold.onPrompt("ses_a")
  queued.push({ type: "user", delivery: "queue" })
  const firstQ = planBoundary(queued)
  check("same for a queued message: a steered compaction goes ahead of every queued prompt", firstQ.tag === "Control")

  // The wrong order (message first) is what apex must never produce: show that the model would promote the message first.
  const wrong = planBoundary([{ type: "user", delivery: "queue" }, { type: "compaction", delivery: "queue" }])
  check("(control) a queued compaction behind a queued message would NOT go first: that is why the delivery is steer", wrong.tag === "Promote")
}
{
  const w = await held()
  w.setNow(IDLE_AT + HOUR + 1000)
  await w.hold.onPrompt("ses_a")
  check("cold cache + held summary: one compaction is requested", w.calls.filter((c) => c === "compact").length === 1)
  check("the summary is now being applied", w.hold.heldOf("ses_a")?.state === "applying")
  // The events of the compaction and of the person's message (enqueued, started) are not a reason to throw the summary away.
  w.hold.activity("ses_a")
  check("their events do not discard it", w.hold.heldOf("ses_a")?.state === "applying")
  // The compaction hook.
  w.messages.ses_a = [...history(), compaction("c1", "running")]
  const given = await w.hold.provide("ses_a")
  check("the compaction hook gets the held summary, no keepID (nothing after the boundary)", given?.summary === SUMMARY && given.keepID === undefined, given)
  check("it is being delivered", w.hold.heldOf("ses_a")?.state === "delivering")
  const again = await w.hold.provide("ses_a")
  check("not handed out twice", again === undefined)
  w.hold.compactionEnded("ses_a")
  check("compaction ended: used, counted, logged with its cost", w.hold.heldOf("ses_a") === undefined && w.stats.used === 1 && w.logs.some((l) => l.includes("USED") && l.includes("122700 tokens")), w.logs)
  check("the idle period is open again for the new context", !S.holdCell().periodDone.has("ses_a"))
}
{
  const marks: string[] = []
  const w = await held({ deps: { markPredumped: (id: string) => void marks.push(id) } })
  w.setNow(IDLE_AT + HOUR + 1000)
  await w.hold.onPrompt("ses_a")
  check("with learn on, the compaction is marked as dumped already", marks.join() === "ses_a")
}
{
  const w = await held({ compactThrows: true })
  w.setNow(IDLE_AT + HOUR + 1000)
  await w.hold.onPrompt("ses_a")
  check("compact() fails: the held summary is discarded, the person's message is untouched (the hook never throws)", w.hold.heldOf("ses_a") === undefined && w.stats.discarded === 1)
}

console.log("\n9. Fallback: apply when the cache expires, the person has not come back")
{
  const w = await held({ config: { applyOn: "expiry" } })
  await w.hold.onPrompt("ses_a")
  check("expiry mode: the prompt hook leaves it alone", !w.calls.includes("compact"))
  check("held, waiting for the expiry", w.hold.heldOf("ses_a")?.state === "held")
  await w.advance(0.1 * HOUR)
  check("at expiry the held summary is applied (one compact, no second model call)", w.calls.filter((c) => c === "compact").length === 1 && w.calls.filter((c) => c === "summarize").length === 1, w.calls)
  check("counted as fallback", w.stats.fallback === 1)
  w.messages.ses_a = [...history(), compaction("c1", "running")]
  check("delivered by the compaction hook", (await w.hold.provide("ses_a"))?.summary === SUMMARY)
}
{
  const w = await held({ config: { applyOn: "expiry" } })
  w.sessions.ses_a.revert = { messageID: "m3" }
  await w.advance(0.1 * HOUR)
  check("fallback: a changed history at expiry applies nothing", !w.calls.includes("compact") && w.hold.heldOf("ses_a") === undefined)
}

// ---------------------------------------------------------------------------
console.log("\n10. Invalidation: every cause discards, OpenCode compacts by itself")
{
  const cause = async (name: string, mutate: (w: any) => void, why: RegExp) => {
    const w = await held()
    mutate(w)
    const given = await w.hold.provide("ses_a")
    check(`${name}: nothing handed out`, given === undefined)
    check(`${name}: discarded, with its reason and cost`, w.hold.heldOf("ses_a") === undefined && w.logs.some((l: string) => why.test(l) && l.includes("not used")), w.logs)
    // And an apply attempt after the change is refused too.
    const v = await held()
    mutate(v)
    v.setNow(IDLE_AT + HOUR + 1000)
    await v.hold.onPrompt("ses_a")
    check(`${name}: a cold resume applies nothing`, !v.calls.includes("compact") && v.hold.heldOf("ses_a") === undefined)
  }
  await cause("revert", (w) => (w.sessions.ses_a.revert = { messageID: "m3" }), /revert/)
  await cause("revert removing the end of history", (w) => (w.messages.ses_a = history().slice(0, 4)), /gone|before the boundary/)
  await cause("edit of an earlier message", (w) => (w.messages.ses_a = history().map((m: any) => (m.id === "m3" ? { ...m, id: "m3b" } : m))), /changed|before the boundary/)
  await cause("another compaction", (w) => (w.messages.ses_a = [compaction("c9", "completed"), user("m8")]), /gone|another compaction/)
  await cause("another compaction after the boundary", (w) => (w.messages.ses_a = [...history(), compaction("c9", "completed")]), /another compaction/)
  await cause("a new message before the boundary", (w) => (w.messages.ses_a = [user("m0"), ...history()]), /before the boundary/)
  await cause("model switch", (w) => (w.sessions.ses_a.model = { providerID: "openai", id: "gpt" }), /model changed/)
  await cause("session archived", (w) => (w.sessions.ses_a.time = { idle: IDLE_AT, archived: 9 }), /archived/)
  await cause("session became a child (fork/move)", (w) => (w.sessions.ses_a.parentID = "ses_other"), /subagent/)
  await cause("session gone", (w) => (w.sessions.ses_a = null), /no longer exists/)
  await cause("a tail too long to keep verbatim", (w) => (w.messages.ses_a = [...history(), ...Array.from({ length: 60 }, (_, i) => user(`t${i}`))]), /more than/)
}
{
  const w = await held()
  w.deps.messages = async () => {
    throw new Error("db busy")
  }
  const given = await w.hold.provide("ses_a")
  check("unreadable history (doubt): nothing handed out, discarded", given === undefined && w.hold.heldOf("ses_a") === undefined && w.logs.some((l) => /doubt/.test(l)))
}
{
  const w = await held()
  w.hold.drop("ses_a", "session deleted")
  check("deleted session: discarded", w.hold.heldOf("ses_a") === undefined && w.logs.some((l) => /session deleted/.test(l)))
  const x = await held()
  x.hold.compactionFailed("ses_a")
  check("a failed compaction discards", x.hold.heldOf("ses_a") === undefined)
  const y = await held()
  y.hold.compactionEnded("ses_a")
  check("a compaction OpenCode wrote by itself (ours not delivered) discards", y.hold.heldOf("ses_a") === undefined && y.stats.used === undefined && y.logs.some((l) => /summarized by itself/.test(l)))
}

console.log("\n11. Other compactions are served from the held summary (automatic, /compact)")
{
  const w = await held()
  w.messages.ses_a = [...history(), compaction("c1", "running")]
  const given = await w.hold.provide("ses_a")
  check("/compact (or the automatic one) while held: the summary, no model call", given?.summary === SUMMARY && given.keepID === undefined)
  check("…and it asked for no new compaction", !w.calls.includes("compact"))
}
{
  const w = await held()
  w.messages.ses_a = [...history(), compaction("c1", "running"), user("m8"), assistant("m9")]
  // The running marker sits between: OpenCode writes it when the compaction starts.
  w.messages.ses_a = [...history(), user("m8"), assistant("m9"), compaction("c1", "running")]
  const given = await w.hold.provide("ses_a")
  check("messages after the boundary stay verbatim: keepID is the first of them", given?.keepID === "m8", given)
}

// ---------------------------------------------------------------------------
console.log("\n12. Nothing after the boundary is lost (property)")
{
  // OpenCode rebuilds the kept text from keepID up to the compaction marker (history.ts withRecentText), and the summary covers
  // everything up to the boundary. Every message must be in one of the two, for any tail.
  let lost = 0
  let runs = 0
  for (let tail = 0; tail <= 12; tail++) {
    for (const marker of [false, true]) {
      const w = await held()
      const base = history()
      const extra = Array.from({ length: tail }, (_, i) => (i % 2 === 0 ? user(`n${i}`) : assistant(`n${i}`)))
      w.messages.ses_a = [...base, ...extra, ...(marker ? [compaction("c1", "running")] : [])]
      const given = await w.hold.provide("ses_a")
      runs++
      const all = w.messages.ses_a.filter((m: any) => m.type !== "compaction").map((m: any) => m.id)
      const covered = new Set(base.map((m: any) => m.id))
      const keepIndex = given?.keepID === undefined ? all.length : all.indexOf(given.keepID)
      const kept = new Set(keepIndex < 0 ? [] : all.slice(keepIndex))
      // With no keepID OpenCode keeps its own tail, which lies inside the covered range, so nothing after the boundary exists then.
      const unaccounted = all.filter((id: string) => !covered.has(id) && !kept.has(id))
      if (!given || unaccounted.length > 0) lost++
    }
  }
  check(`${runs} histories with a tail of 0..12 messages: no message outside both the summary and the verbatim part`, lost === 0, { lost })
}

// ---------------------------------------------------------------------------
console.log("\n13. Memory first, and never for long")
{
  const order: string[] = []
  const w = world({
    deps: { dumpMs: 3 * 60_000, dump: async (_id: string, ms: number) => void order.push(`dump:${Math.round(ms / 1000)}`) },
    summarize: () => (order.push("summarize"), { ok: true, text: SUMMARY, spent: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }),
  })
  w.hold.arm("ses_a")
  await settle()
  await w.advance(0.9 * HOUR)
  check("the dump runs before the summary, capped by the dump plazo", order[0] === "dump:180" && order[1] === "summarize", order)
  check("held after the dump", w.hold.heldOf("ses_a") !== undefined)
}
{
  const order: string[] = []
  const w = world({ deps: { dumpMs: 3 * 60_000, dump: async () => { order.push("dump"); throw new Error("fork failed") } } })
  w.hold.arm("ses_a")
  await settle()
  await w.advance(0.9 * HOUR)
  check("a failing dump does not stop the summary", w.calls.includes("summarize") && w.logs.some((l) => /dump failed/.test(l)))
}
{
  // The dump may run a turn in the session: the cache is used again, so the life counts from the dump's end.
  const w = world({
    deps: {
      dumpMs: 3 * 60_000,
      dump: async () => {
        w.sessions.ses_a.time.idle = w.now()
        w.messages.ses_a!.push(user("m8"), assistant("m9"), idleMark("m10"))
      },
    },
  })
  w.hold.arm("ses_a")
  await settle()
  await w.advance(0.9 * HOUR)
  const h = w.hold.heldOf("ses_a")
  check("after a dump that ran a turn, the summary covers the new boundary", h?.covers.lastID === "m10", h?.covers)
  check("…and the cache life counts from the dump's end", h?.idleAt > IDLE_AT)
}
{
  // Not enough time before the cache expires: no dump, but the summary still goes.
  const w = world({ config: { cacheMinutes: 31 }, deps: { dump: async () => void w.calls.push("dump") } })
  w.hold.arm("ses_a")
  await settle()
  await w.advance(0.9 * 31 * 60_000)
  check("a short cache life still prepares the summary", w.calls.includes("summarize"))
}

// ---------------------------------------------------------------------------
console.log("\n14. Several plugin instances, a reload, a restart")
{
  resetCell()
  const a = world()
  const b = createHoldCompactor({ ...a.deps })
  a.hold.arm("ses_a")
  b.arm("ses_a")
  await settle()
  await a.advance(0.9 * HOUR)
  check("two instances of the process: only one prepares", a.calls.filter((c) => c === "summarize").length === 1, a.calls)
  check("…and one summary is held", S.holdCell().held.size === 1)
}
{
  const w = await held()
  w.hold.dispose()
  check("a plugin reload (dispose) keeps the held summary in the process", w.hold.heldOf("ses_a")?.state === "held")
  const reloaded = createHoldCompactor(w.deps)
  check("…and the new instance sees it", reloaded.heldOf("ses_a")?.text === SUMMARY)
  w.messages.ses_a = [...history(), compaction("c1", "running")]
  check("…and can hand it over", (await reloaded.provide("ses_a"))?.summary === SUMMARY)
}
{
  const w = await held()
  resetCell()
  const restarted = createHoldCompactor(w.deps)
  check("a server restart (new process: empty cell) holds nothing", restarted.heldOf("ses_a") === undefined)
}

// ---------------------------------------------------------------------------
console.log("\n15. The copy: order of calls, tags, cleanup")
{
  const calls: string[] = []
  const requests: any[] = []
  const io = (over: any = {}) => ({
    now: () => Date.now(),
    log: () => undefined,
    request: async (method: string, path: string, body?: unknown) => {
      requests.push({ method, path, body })
      calls.push(`${method} ${path.replace(/ses_[a-z]+/g, "ID")}`)
      if (method === "POST") return { ok: true, json: { data: { id: "ses_copy" } } }
      return { ok: over.deleteFails ? false : true }
    },
    watchTurn: (id: string) => (calls.push(`watch ${id}`), { done: Promise.resolve(over.turn ?? "succeeded"), cancel: () => calls.push("cancel") }),
    send: async (id: string, text: string) => (calls.push(`send ${id}`), over.sendFails ? false : true),
    archive: async () => (calls.push("archive"), true),
    reply: async () => (calls.push("reply"), over.reply === undefined ? { text: SUMMARY, usedTools: false, error: false, spent: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } } : over.reply),
    ...over.io,
  })
  const ok = await F.summarizeInFork(io(), "ses_root", "PROMPT", 1000)
  check("a usable reply comes back with its cost", ok.ok === true && ok.text === SUMMARY && ok.spent.cacheRead === 3)
  check("order: fork, tag, archive, watch BEFORE send, reply, delete", calls.join("|") === "POST /api/session/ID/fork|PATCH /api/session/ID|archive|watch ses_copy|send ses_copy|reply|cancel|DELETE /api/session/ID", calls)
  const tag = requests.find((r) => r.method === "PATCH")
  check("tagged archived and as apex's (memory copy + summary copy, with the root)", tag.body.archived === true && tag.body.metadata.apexMemoryFork === "ses_root" && tag.body.metadata.apexCompactFork === "ses_root", tag.body)

  const gone = async (name: string, over: any, why: RegExp) => {
    calls.length = 0
    const out = await F.summarizeInFork(io(over), "ses_root", "PROMPT", 1000)
    check(`${name}: not ok (${(out as any).reason})`, !out.ok && why.test((out as any).reason))
    check(`${name}: the copy is deleted anyway`, calls.some((c) => c.startsWith("DELETE")), calls)
  }
  await gone("turn failed", { turn: "failed" }, /failed/)
  await gone("the reply used a tool", { reply: { text: "x", usedTools: true, error: false, spent: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }, /tool/)
  await gone("reply with an error", { reply: { text: "x", usedTools: false, error: true, spent: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } }, /failed/)
  await gone("no reply", { reply: null }, /no reply|left no/)
  await gone("prompt not sent", { sendFails: true }, /not be sent/)
  await gone("the turn never ends", { io: { watchTurn: () => ({ done: new Promise(() => undefined), cancel: () => undefined }) } }, /did not finish/)
  const failedFork = await F.summarizeInFork(io({ io: { request: async () => ({ ok: false }) } }), "ses_root", "P", 1000)
  check("the copy cannot be created: reason, nothing to delete", !failedFork.ok && /not created/.test((failedFork as any).reason))

  check("replyOf: the last assistant message, its text and cost", (() => {
    const r = F.replyOf([user("a"), { type: "assistant", content: [{ type: "text", text: "tool talk" }, { type: "tool", name: "x" }] }, { type: "assistant", content: [{ type: "text", text: "A" }, { type: "text", text: "B" }], tokens: { input: 5, output: 1, reasoning: 2, cache: { read: 7, write: 8 } } }])
    return r.text === "A\nB" && !r.usedTools && !r.error && r.spent.output === 3 && r.spent.cacheRead === 7
  })())
  check("replyOf: a final message with a tool part is flagged", F.replyOf([{ type: "assistant", content: [{ type: "tool", name: "x" }] }]).usedTools === true)
  check("replyOf: nothing to read", F.replyOf([user("a")]) === undefined)

  // The mark the permission hook of advisor.ts reads to deny every tool of the copy.
  const { Effect: Fx } = await import("effect")
  const MF = await import(`${APEX}/core/memory-fork.ts`)
  const meta: Record<string, any> = {
    ses_copy: { apexMemoryFork: "ses_root", apexCompactFork: "ses_root" },
    ses_memcopy: { apexMemoryFork: "ses_root" },
    ses_plain: {},
  }
  const metaCtx: any = { session: { get: ({ sessionID }: any) => Fx.succeed({ metadata: meta[sessionID] }) } }
  check("isSummaryFork: only the summary copy", (await MF.isSummaryFork(metaCtx, "ses_copy")) === true && (await MF.isSummaryFork(metaCtx, "ses_memcopy")) === false && (await MF.isSummaryFork(metaCtx, "ses_plain")) === false)
  check("the summary copy is also a memory copy (every exclusion of those holds)", (await MF.memoryForkRoot(metaCtx, "ses_copy")) === "ses_root")
}

// ---------------------------------------------------------------------------
console.log("\n16. Wiring: the hooks the module registers")
{
  const { Effect, Stream, Scope } = await import("effect")
  resetCell()
  const registered: Record<string, any> = {}
  const compactCalls: any[] = []
  const sessionsRO: any = { ses_a: { time: { idle: IDLE_AT }, model: MODEL } }
  const msgs = [...history()]
  const ctx: any = {
    location: { directory: "/p" },
    session: {
      hook: (name: string, fn: any) => Effect.sync(() => void (registered[name] = fn)),
      get: ({ sessionID }: any) => Effect.succeed(sessionsRO[sessionID]),
      context: () => Effect.succeed(msgs),
      compact: (input: any) => Effect.sync(() => void compactCalls.push(input)),
      form: { list: () => Effect.succeed([]) },
    },
    permission: { list: () => Effect.succeed([]) },
    model: { list: () => Effect.succeed({ data: [] }) },
    event: { subscribe: () => Stream.empty },
  }
  const { register } = await import(`${APEX}/idle-compact.ts`)
  const program = Effect.scoped(register(ctx, { mode: "hold", minTokens: 100_000 })) as any
  await Effect.runPromise(program)
  check("registers idle, prompt and compaction hooks", typeof registered["experimental.idle"] === "function" && typeof registered.prompt === "function" && typeof registered.compaction === "function", Object.keys(registered))

  // Seed a held summary as if prepared, with an old cache.
  const seeded = S.coverOf(msgs)
  S.holdCell().held.set("ses_a", { sessionID: "ses_a", text: SUMMARY, covers: seeded, model: "anthropic/claude#high", contextTokens: 124_500, preparedAt: Date.now(), idleAt: Date.now() - 2 * HOUR, lifeMs: HOUR, spent: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }, state: "held" })
  await Effect.runPromise(registered.prompt({ sessionID: "ses_a", prompt: { text: "hello" } }))
  check("prompt hook with a cold cache: steered compaction requested before it returns", compactCalls.length === 1 && compactCalls[0].delivery === "steer" && compactCalls[0].sessionID === "ses_a", compactCalls)

  msgs.push(compaction("c1", "running"))
  const event: any = { sessionID: "ses_a", result: undefined }
  await Effect.runPromise(registered.compaction(event))
  check("compaction hook sets `result.summary` (skips the model call)", event.result?.summary === SUMMARY, event.result)
  check("…without metadata when nothing follows the boundary", event.result.metadata === undefined)

  // With a tail.
  S.holdCell().held.clear()
  S.holdCell().applying.clear()
  msgs.length = 0
  msgs.push(...history())
  const seeded2 = S.coverOf(msgs)
  S.holdCell().held.set("ses_a", { sessionID: "ses_a", text: SUMMARY, covers: seeded2, model: "anthropic/claude#high", contextTokens: 124_500, preparedAt: Date.now(), idleAt: Date.now(), lifeMs: HOUR, spent: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }, state: "held" })
  msgs.push(user("m8"), assistant("m9"), compaction("c1", "running"))
  const withTail: any = { sessionID: "ses_a" }
  await Effect.runPromise(registered.compaction(withTail))
  check("compaction hook with later messages: metadata.keepID is the first of them", withTail.result?.metadata?.keepID === "m8", withTail.result)

  const other: any = { sessionID: "ses_zzz" }
  await Effect.runPromise(registered.compaction(other))
  check("a session with nothing held: the hook leaves `result` alone", other.result === undefined)
  const preset: any = { sessionID: "ses_a", result: { summary: "someone else's" } }
  S.holdCell().held.set("ses_a", { ...S.holdCell().held.get("ses_a") ?? { sessionID: "ses_a" } })
  await Effect.runPromise(registered.compaction(preset))
  check("a result another plugin already set is not replaced", preset.result.summary === "someone else's")

  // Eager mode is not touched by any of this.
  const eagerHooks: Record<string, any> = {}
  const eagerCtx = { ...ctx, session: { ...ctx.session, hook: (name: string, fn: any) => Effect.sync(() => void (eagerHooks[name] = fn)) } }
  await Effect.runPromise(Effect.scoped(register(eagerCtx, { afterMinutes: 50 })) as any)
  check("eager (default) registers only the idle hook: no prompt or compaction hook", eagerHooks["experimental.idle"] !== undefined && eagerHooks.prompt === undefined && eagerHooks.compaction === undefined, Object.keys(eagerHooks))

  // A host without the hooks: one line, no crash.
  const bare: any = { ...ctx, session: { get: ctx.session.get } }
  const out = await Effect.runPromise(Effect.scoped(register(bare, { mode: "hold" })) as any)
  check("a host without session.hook: feature off, no crash", out === undefined)
}

// ---------------------------------------------------------------------------
console.log("\n17. Config: additive")
{
  const cfg = apexConfigSchema.parse({})
  check("default mode is hold (2.5.0-beta.1; it was eager)", cfg.idleCompact.mode === "hold" && cfg.idleCompact.afterMinutes === 50)
  check("hold defaults: 100k tokens, resume, 6 a day", cfg.idleCompact.minTokens === 100_000 && cfg.idleCompact.applyOn === "resume" && cfg.idleCompact.maxSummariesPerDay === 6 && cfg.idleCompact.cacheMinutes === undefined)
  const old = apexConfigSchema.parse({ idleCompact: { afterMinutes: 9, minContextTokens: 500 } })
  check("a 2.4.8 idleCompact block parses; its mode is the new default unless the loader keeps eager", old.idleCompact.afterMinutes === 9 && old.idleCompact.minContextTokens === 500 && old.idleCompact.mode === "hold")
  const kept = keepTwoFourMeaning(old, { modules: { idleCompact: true }, idleCompact: { afterMinutes: 9, minContextTokens: 500 } })
  check("modules.idleCompact: true with no mode keeps eager (the 2.4 meaning)", kept.idleCompact.mode === "eager" && keepTwoFourMeaning(old, { idleCompact: { afterMinutes: 9 } }).idleCompact.mode === "hold" && keepTwoFourMeaning(old, { modules: { idleCompact: true }, idleCompact: { mode: "hold" } }).idleCompact.mode === "hold")
  const hold = apexConfigSchema.parse({ idleCompact: { mode: "hold", cacheMinutes: 45, applyOn: "expiry", minTokens: 50_000 } })
  check("hold options parse", hold.idleCompact.mode === "hold" && hold.idleCompact.cacheMinutes === 45 && hold.idleCompact.applyOn === "expiry" && hold.idleCompact.minTokens === 50_000)
  check("a bad mode is refused", !apexConfigSchema.safeParse({ idleCompact: { mode: "sometimes" } }).success)
  check("swarm.compactionAgent is on by default (2.5.0-beta.1; it was off)", cfg.swarm.compactionAgent === true)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
