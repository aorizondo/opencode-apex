/**
 * The permission record's wiring: the grants subscription (core/grants.ts) with a fake OpenCode context, and the hooks that
 * note a reason (core/risk-classes.ts `applyRiskClasses`, advisor.ts). `fromUser: false` still creates no grant now that permission
 * events are subscribed; only `asked` is claimed; noting never changes `effect`.
 * The advisor's evaluate hook needs its whole session stack to run, so its call sites are checked by their source shape.
 * Run: bun test/permission-record-wiring.test.ts   (fake contexts, no OpenCode)
 */
import { Effect, Queue, Stream } from "effect"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const grants = await import(`${APEX}/core/grants.ts`)
const rec = await import(`${APEX}/core/permission-record.ts`)
const { defaultGrantsConfig } = await import(`${APEX}/core/config.ts`)
const { applyRiskClasses } = await import(`${APEX}/core/risk-classes.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` ${JSON.stringify(detail).slice(0, 400)}`}`)
  }
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const base = mkdtempSync(join(tmpdir(), "apex-record-wiring-"))
const claims = () => [...(((globalThis as any)[Symbol.for("apex.events.claimed.v1")] as Map<string, number> | undefined)?.keys() ?? [])]

/** One fake context: the subscription's types, a queue that feeds it, the hooks and the session lookups. */
async function makeCtx() {
  const queue = await Effect.runPromise(Queue.unbounded<any>())
  const state = { types: [] as string[], gets: 0 }
  const ctx: any = {
    location: { directory: base },
    permission: { hook: () => Effect.void },
    event: {
      subscribe: (options: any) => {
        state.types = options.types
        return Stream.fromQueue(queue)
      },
    },
    command: { transform: (fn: any) => Effect.sync(() => fn({ add: () => {} })) },
    session: { get: () => Effect.sync(() => (state.gets++, { parentID: "ses_parent", directory: base })) },
  }
  return { ctx, queue, state }
}

console.log("grants wiring, fromUser: false")
{
  rec.resetRecord()
  const one = await makeCtx()
  const two = await makeCtx()
  const config = { ...defaultGrantsConfig(), fromUser: false }
  const env = (n: number, type: string, data: Record<string, unknown>) => ({ id: `evt_${n}`, type, created: 10_000 + n * 100, data, location: { directory: base } })
  const events = [
    env(1, "permission.asked", { id: "per_w1", sessionID: "ses_w", action: "shell", resources: ["git push"], save: ["git push *"], source: { type: "tool", messageID: "m", id: "call_w1" } }),
    env(2, "permission.replied", { sessionID: "ses_w", requestID: "per_w1", reply: "once" }),
    env(3, "session.tool.success", { sessionID: "ses_w", id: "call_w1" }),
  ]
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* grants.registerGrants(one.ctx, config, { base })
        yield* grants.registerGrants(two.ctx, config, { base })
        yield* Effect.promise(async () => {
          // Both instances see every event, as on OpenCode's global bus.
          for (const event of events) {
            await Effect.runPromise(Queue.offer(one.queue, event))
            await Effect.runPromise(Queue.offer(two.queue, event))
          }
          await sleep(100)
          await rec.recordWritten()
        })
      }) as Effect.Effect<void, never, never>,
    ),
  )
  check("the record's events are subscribed with fromUser false", ["permission.asked", "permission.replied", "session.tool.success", "session.execution.succeeded"].every((type) => one.state.types.includes(type)), one.state.types)
  const grantDir = join(base, "apex", "grants")
  const grantFiles = existsSync(grantDir) ? readdirSync(grantDir).filter((name) => name !== "stats.json") : []
  check("a 'once' creates no grant with fromUser false", grantFiles.length === 0, grantFiles)
  const file = rec.recordFile(base)
  const written = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []
  check("two instances, one request: one line", written.length === 1 && written[0]?.end === "once" && written[0]?.ms === 100, written)
  check("the kind comes from the session (a parent: child), looked up once", written[0]?.kind === "child" && one.state.gets + two.state.gets <= 1, { gets: one.state.gets + two.state.gets })
  const ours = claims().filter((key) => key.startsWith("permission.record|"))
  check("only asked is claimed", ours.length === 1 && ours[0] === "permission.record|evt_1", ours)
}

console.log("session kind lookups")
{
  const { ctx, state } = await makeCtx()
  ctx.session.get = () => Effect.sync(() => (state.gets++, undefined))
  const kinds = await Promise.all([grants.sessionKindFor(ctx, "ses_k"), grants.sessionKindFor(ctx, "ses_k"), grants.sessionKindFor(ctx, "ses_k")])
  check("parallel lookups of one session share one session.get", state.gets === 1 && kinds.every((kind) => kind === "unknown"))
  await grants.sessionKindFor(ctx, "ses_k")
  check("an unknown kind is cached for a while", state.gets === 1)
  await grants.sessionKindFor(ctx, "ses_k", Date.now() + 31_000)
  check("and looked up again after it", state.gets === 2)
}

console.log("risk classes note the reason, effect as the verdict says")
{
  rec.resetRecord()
  const file = join(base, "swarm.jsonl")
  const options = { file, kindOf: async () => "root" as const, writer: rec.appendRecordLine }
  const raising = { decide: () => ({ effect: "ask", id: "mcp-write", route: "advisor", rule: "ask mcp x_*" }), report: () => [], mcpOf: () => undefined } as any
  const event: any = { sessionID: "ses_sw", agent: "fixer", action: "beeper_send_message", resources: ["*"], source: { type: "tool", messageID: "m", id: "call_sw" }, effect: "allow" }
  const before = applyRiskClasses(event, raising)
  check("raised to ask, and the prompt names the class", before === "allow" && event.effect === "ask" && event.message === "[apex · risk mcp-write] this tool changes something in another service", event)
  rec.recordPermissionEvent({ type: "permission.asked", created: 1, data: { id: "per_sw", sessionID: "ses_sw", action: "beeper_send_message", resources: ["*"], source: event.source } }, options)
  rec.recordPermissionEvent({ type: "permission.replied", created: 2, data: { requestID: "per_sw", reply: "reject" } }, options)
  await rec.recordWritten()
  check("the request carries safe-default", JSON.parse(readFileSync(file, "utf8").trim()).reason === "safe-default")
  const quiet = { decide: () => null, report: () => [], mcpOf: () => undefined } as any
  const untouched: any = { sessionID: "ses_sw", agent: "fixer", action: "read", resources: ["a"], effect: "allow" }
  check("no verdict: nothing noted, effect unchanged", applyRiskClasses(untouched, quiet) === null && untouched.effect === "allow" && rec.recordSizes().notes === 0)
}

console.log("advisor: each branch notes its reason and leaves effect alone")
{
  const source = readFileSync(join(APEX, "advisor.ts"), "utf8")
  const notes = [...source.matchAll(/^.*(?:note|clear)PermissionReason\(.*$/gm)].map((match) => match[0].trim())
  const reasons = [...source.matchAll(/notePermissionReason\(e, "([a-z-]+)"\)/g)].map((match) => match[1])
  check("every reason of the advisor is noted", ["filtered-action", "breaker", "muted", "timeout", "not-decisive", "collision"].every((reason) => reasons.includes(reason)), reasons)
  check("no note or clear line writes effect", notes.length >= 10 && notes.every((line) => !/effect\s*=[^=]/.test(line)), notes)
  const guarded = [...source.matchAll(/^\s*(.*)notePermissionReason\(e, "(filtered-action|breaker|muted|timeout)"\)/gm)].map((match) => match[1] ?? "")
  check("filtered, breaker, muted and timeout only note a request still at ask", guarded.length === 4 && guarded.every((prefix) => prefix.includes('e.effect === "ask"')), guarded)
  check("not-decisive only when the effect stayed ask", [...source.matchAll(/if \(e\.effect !== "ask"\) clearPermissionReason\(e\)\n\s*else if \(!decisive\) notePermissionReason\(e, "not-decisive"\)/g)].length === 2)
  check("collision right after the hook set ask itself", /e\.effect = "ask"\n\s*markForcedAsk\(e\)[^\n]*\n\s*notePermissionReason\(e, "collision"\)/.test(source))
  const hook = source.indexOf("const judges = buildActionFilter(config.actions)")
  check("the filter is built once, outside the hook", hook > 0 && source.indexOf("judges(e.action)") > hook && !source.includes("actionFilter.has("))
}

rmSync(base, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failures`)
if (failed) process.exit(1)