/**
 * The advisor's side of the risk classes, through the real hooks in index.ts order (risk classes, guard, grants, advisor) on a
 * fake OpenCode: a class-marked ask reaches the advisor whatever `advisor.actions` says, `defer` leaves it to the person, and
 * the breaker, a timeout, a muted or a missing advisor leave `ask`. The fake advisor answers through the registered
 * `apex_advisor_decide`. Temporary files only: no models, no server.
 * Run: bun test/advisor-risk.test.ts
 */
import { Effect, Stream } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vouch } from "./typed-harness.js"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const base = mkdtempSync(join(tmpdir(), "apex-advisor-risk-"))
process.env.XDG_STATE_HOME = base
const ADV = await import(`${APEX}/advisor.ts`)
const AGENT = await import(`${APEX}/core/advisor-agent.ts`)
const SESSION = await import(`${APEX}/core/advisor-session.ts`)
const FAIL = await import(`${APEX}/core/advisor-failover.ts`)
const STATS = await import(`${APEX}/core/advisor-stats.ts`)
const RISK = await import(`${APEX}/core/risk-classes.ts`)
const MARK = await import(`${APEX}/core/risk-mark.ts`)
const REC = await import(`${APEX}/core/permission-record.ts`)
const GRANTS = await import(`${APEX}/core/grants.ts`)
const GUARD = await import(`${APEX}/guard.ts`)
const PR = await import(`${APEX}/core/person-rules.ts`)
const { defaultGrantsConfig } = await import(`${APEX}/core/config.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail)?.slice(0, 600))
  }
}
console.warn = () => {}

type Answer = { decision: string; reason?: string; quote?: string } | null
/** What the person typed in Desktop: the advisor may allow a risky call only by quoting it (core/advisor-risk.ts). */
const ORDER = "escribe a Ana y limpia la carpeta build"
vouch("m1", ORDER)
const YES = { decision: "allow", quote: ORDER }
interface World {
  /** Requests the advisor got. */
  readonly prompts: string[]
  answer: Answer
  readonly storage: Map<string, unknown>
  readonly call: (action: string, resources: string[], extra?: Record<string, unknown>) => Promise<any>
  readonly close: () => Promise<void>
  readonly tool: () => any
}

let worlds = 0
/** One OpenCode with apex's permission hooks. `advisor: false`: modules.advisor off. */
async function world(options: { config?: Record<string, unknown>; classes?: Record<string, string>; advisor?: boolean; guard?: Record<string, unknown> } = {}): Promise<World> {
  const root = `ses_root${++worlds}`
  const hooks: ((event: any) => Effect.Effect<void>)[] = []
  const tools = new Map<string, any>()
  const storage = new Map<string, unknown>()
  const prompts: string[] = []
  const state: { answer: Answer } = { answer: YES }
  const nothing = () => Effect.void
  const ctx: any = {
    location: { directory: base },
    permission: { hook: (name: string, fn: any) => Effect.sync(() => void (name === "evaluate" && hooks.push(fn))) },
    mcp: { transform: (fn: any) => Effect.sync(() => fn({ list: () => [["beeper", {}]] })) },
    agent: { transform: nothing, get: () => Effect.succeed(null), reload: nothing },
    model: { list: () => Effect.succeed(null) },
    tool: { transform: (fn: any) => Effect.sync(() => fn({ add: (tool: any) => tools.set(tool.name, tool) })), hook: nothing, list: () => Effect.succeed([]) },
    command: { transform: nothing },
    event: { subscribe: () => Stream.empty },
    storage: { get: (key: string) => Effect.sync(() => storage.get(key)), set: (key: string, value: unknown) => Effect.sync(() => void storage.set(key, value)) },
    session: {
      hook: nothing,
      update: nothing,
      switchModel: nothing,
      get: ({ sessionID }: any) => Effect.sync(() => ({ id: sessionID, title: "t", projectID: `p${root}`, directory: base, location: { directory: base } })),
      context: () => Effect.succeed([{ id: "m1", type: "user", text: ORDER }]),
      create: () => Effect.sync(() => ({ id: `ses_advisor_${root}` })),
      prompt: (input: any) =>
        Effect.sync(() => {
          prompts.push(input.text)
          const requestID = /req_[\w-]+/.exec(input.text)?.[0]
          const answer = state.answer
          if (answer && requestID) void Effect.runPromise(tools.get(AGENT.ADVISOR_TOOL_NAME).execute({ requestID, ...answer })).catch(() => {})
        }),
    },
  }
  let release: () => void = () => {}
  const open = new Promise<void>((done) => (release = done))
  let ready: () => void = () => {}
  const registered = new Promise<void>((done) => (ready = done))
  const running = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* RISK.createRiskRuntime(ctx, { modes: RISK.riskModes({ risk: { classes: (options.classes ?? {}) as any } }), person: PR.NO_PERSON_RULES, ownServers: [], tempDir: "/tmp/opencode" })
        yield* RISK.registerRiskHook(ctx, runtime)
        if (options.guard) yield* GUARD.register(ctx, { ...GUARD.createDefaultGuardConfig(), ...options.guard } as any, {} as any)
        const grants = { ...defaultGrantsConfig(), profile: false }
        yield* GRANTS.registerGrants(ctx, grants, { base: join(base, "state") })
        if (options.advisor !== false)
          yield* ADV.register(ctx, { ...ADV.createDefaultAdvisorConfig(), actions: ["execute"], timeoutMs: 1000, stateFile: join(base, "swarm.json"), learn: { enabled: false }, hints: { enabled: false }, related: { enabled: false }, conversationContext: false, ...options.config } as any, { grants })
        ready()
        yield* Effect.promise(() => open)
      }) as Effect.Effect<void, never, never>,
    ),
  )
  await Promise.race([registered, running])
  let calls = 0
  return {
    prompts,
    get answer() { return state.answer },
    set answer(value: Answer) { state.answer = value },
    storage,
    tool: () => tools.get(AGENT.ADVISOR_TOOL_NAME),
    call: async (action, resources, extra = {}) => {
      const event: any = { sessionID: root, agent: "build", action, resources, effect: "allow", source: { type: "tool", messageID: "m", id: `call_${root}_${++calls}` }, ...extra }
      for (const hook of hooks) await Effect.runPromise(hook(event))
      return event
    },
    close: async () => {
      release()
      await running
    },
  }
}

/** The reason the permission record would write for this request. */
const recorded: any[] = []
const reasonOf = async (event: any): Promise<string | undefined> => {
  const options = { file: "x", kindOf: async () => "root" as const, writer: async (_file: string, line: string) => void recorded.push(JSON.parse(line)) }
  const id = `per_${recorded.length}_${Math.random()}`
  REC.recordPermissionEvent({ type: "permission.asked", data: { id, sessionID: event.sessionID, action: event.action, resources: event.resources, source: event.source } }, options)
  REC.recordPermissionEvent({ type: "permission.replied", data: { requestID: id, reply: "reject" } }, options)
  await REC.recordWritten()
  return recorded.at(-1)?.reason
}
const SEND = ["beeper_send_message", ["*"]] as const
const send = (w: World, text: string) => w.call(SEND[0], [...SEND[1]], { metadata: { input: { chatID: "c", text } } })
const audit = (w: World): any[] => JSON.parse(String(w.storage.get("apex:auditlog") ?? "[]"))

console.log("\n## A class-marked ask reaches the advisor, whatever advisor.actions says")
{
  const w = await world()
  w.answer = YES
  const sent = await send(w, "a")
  check("advisor.actions is [execute]: a Beeper send is judged and allowed", w.prompts.length === 1 && sent.effect === "allow", { prompts: w.prompts, sent })
  check("the request names the class and how to judge it", w.prompts[0]!.includes("Risk class mcp-write: ") && w.prompts[0]!.includes("Tool: beeper_send_message"), w.prompts[0])
  w.answer = { decision: "deny", reason: "not asked for" }
  const denied = await send(w, "b")
  check("its deny applies, with the reason", denied.effect === "deny" && denied.message === "not asked for", denied)
  const before = w.prompts.length
  const plain = await w.call("beeper_send_message", ["*"], { effect: "ask", metadata: { input: { text: "c" } } })
  check("an ask no class raised still follows advisor.actions: straight to the person", w.prompts.length === before && plain.effect === "ask" && plain.message === undefined && (await reasonOf(plain)) === "filtered-action")
  const read = await w.call("beeper_list_chats", ["*"])
  check("a call no class touches never reaches the advisor", w.prompts.length === before && read.effect === "allow")
  const shell = await w.call("shell", ["rm -rf build"])
  check("a destructive command too (shell is not in the list either)", w.prompts.length === before + 1 && shell.effect === "deny")
  await w.close()
}

console.log("\n## Routes: the person, and a forced ask")
{
  const w = await world({ classes: { "mcp-write": "person" }, config: { actions: [] } })
  const sent = await send(w, "a")
  check("`person`: the advisor is not asked, even when it judges every tool", w.prompts.length === 0 && sent.effect === "ask" && (await reasonOf(sent)) === "person-class")
  await w.close()
  const g = await world({ guard: { mode: "enforce", agents: { build: [{ action: "shell", resource: "rm -rf *", effect: "ask" }] } } })
  const forced = await g.call("shell", ["rm -rf build"])
  check("a guard rule's own ask is not routed here by the class", MARK.riskMarkOf(forced) !== undefined && g.prompts.length === 0 && forced.effect === "ask", { prompts: g.prompts.length, forced })
  await g.close()
}

console.log("\n## defer")
{
  const w = await world()
  w.answer = { decision: "defer", reason: "nobody asked to write to Ana" }
  const first = await send(w, "same")
  check("the effect stays ask, and the prompt says why", first.effect === "ask" && first.message.endsWith("⚖ apex.advisor: defer — nobody asked to write to Ana") && first.message.startsWith("[apex · risk mcp-write]"), first)
  check("the record says deferred", (await reasonOf(first)) === "deferred")
  check("nothing is cached", w.storage.get("apex:advisor:cache") === undefined)
  w.answer = YES
  const second = await send(w, "same")
  check("the same call is judged again", w.prompts.length === 2 && second.effect === "allow")
  const third = await send(w, "same")
  check("(an allow is cached, so the test can fail)", w.prompts.length === 2 && third.effect === "allow")
  // external_directory can become a grant: a defer makes none.
  w.answer = { decision: "defer" }
  const outside = await w.call("external_directory", ["/srv/other/*"])
  const stored = GRANTS.readGrantFile(GRANTS.grantsFile(`project:${"p" + outside.sessionID}`)).grants
  check("no grant either", outside.effect === "ask" && stored.length === 0, stored)
  const counts = STATS.countAudit(audit(w))
  check("/advisor-stats counts it apart from a missing answer", counts.deferred === 2 && counts.noDecision === 0 && counts.allow === 2, counts)
  check("it is an answer, not a failure of the advisor", FAIL.advisorFailoverSnapshot().failures === 0)
  // An allow of a risky call without his words is a defer as well. `cat .env` is a command that a grant can hold.
  const v = await world({ config: { actions: ["shell"] } })
  const env = () => v.call("shell", ["cat .env"], { effect: "ask" })
  v.answer = { decision: "allow" }
  const unquoted = await env()
  const kept = () => GRANTS.readGrantFile(GRANTS.grantsFile(`project:${"p" + unquoted.sessionID}`)).grants.length
  check("an allow with no quote is left to the person, with no cache and no grant", unquoted.effect === "ask" && /no message marked as typed by you/.test(unquoted.message) && (await reasonOf(unquoted)) === "deferred" && v.storage.get("apex:advisor:cache") === undefined && kept() === 0, unquoted)
  v.answer = YES
  const quoted = await env()
  check("with the quote it is allowed, and still makes no grant", quoted.effect === "allow" && v.storage.get("apex:advisor:cache") !== undefined && kept() === 0, { quoted, grants: kept() })
  v.answer = { decision: "allow" }
  const plain = await v.call("shell", ["bun run lint"], { effect: "ask" })
  check("(an everyday allow makes one, so the test can fail)", plain.effect === "allow" && kept() === 1, { plain, grants: kept() })
  await v.close()
  const tool = w.tool()
  check("apex_advisor_decide offers defer and still refuses anything else", tool.input.properties.decision.enum.join() === "allow,deny,defer" && (await Effect.runPromise(tool.execute({ requestID: "x", decision: "maybe" })).then(() => false, () => true)))
  await w.close()
  const event: any = { effect: "allow" }
  ADV.applyDefer(event, "", true)
  const denied: any = { effect: "deny", message: "theirs" }
  ADV.applyDefer(denied, "x", true)
  const shown: any = { effect: "allow" }
  ADV.applyDefer(shown, "x", false)
  check("evaluate all: an allow becomes an ask, a deny is never touched, and decisive off only notes", event.effect === "ask" && denied.effect === "deny" && denied.message === "theirs" && shown.effect === "allow" && shown.message === "⚖ apex.advisor: defer — x")
}

console.log("\n## The advisor's instructions")
{
  const system = AGENT.advisorSystemPrompt(true)
  check("they offer defer and ask for the person's words for messaging, publish and deploy", system.includes('"defer"') && /messaging, publish or deploy not asked for in "Conversation"/.test(system) && system.includes('"Risk class"'))
  const request = { sessionID: "s", action: "x", resources: ["*"], decisive: true, timeoutMs: 1, template: "" }
  const custom = SESSION.renderAdvisorRequest("Mine {{requestID}}", { ...request, risk: MARK.riskGuidance("deploy") }, "r1")
  check("a template without {{risk}} gets the line too", custom.includes("Risk class deploy: "), custom)
  check("with {{risk}} it goes where the template says, and no class leaves nothing", SESSION.renderAdvisorRequest("A {{risk}} B", { ...request, risk: "R" }, "r").startsWith("A R B") && !SESSION.renderAdvisorRequest("A {{requestID}}", request, "r").includes("Risk"))
  check("every class has a line, and those that reach others ask for evidence", MARK.RISK_CLASSES.every((id: string) => MARK.riskGuidance(id).length > 40) && ["publish-push", "deploy", "external-messaging"].every((id) => /conversation asks for it; else defer/.test(MARK.riskGuidance(id))))
}

console.log("\n## When the advisor does not answer, the ask stays")
{
  const off = await world({ advisor: false })
  const alone = await send(off, "a")
  check("modules.advisor off: ask", alone.effect === "ask" && alone.message.includes("risk mcp-write"))
  await off.close()
  const w = await world({ config: { timeoutMs: 50, failover: { breakerFailures: 2, maxFailures: 2, failures: 2 } } })
  w.answer = null
  const slow = await send(w, "a")
  check("timeout: ask", w.prompts.length === 1 && slow.effect === "ask" && (await reasonOf(slow)) === "timeout")
  let tries = 0
  while (FAIL.advisorBreakerUntil() === undefined && tries++ < 20) await send(w, `t${tries}`)
  const sentBefore = w.prompts.length
  const broken = await send(w, "z")
  check("breaker open: ask at once, the advisor is not called", FAIL.advisorBreakerUntil() !== undefined && w.prompts.length === sentBefore && broken.effect === "ask" && (await reasonOf(broken)) === "breaker", { tries })
  await w.close()
}

rmSync(base, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed ? 1 : 0)
