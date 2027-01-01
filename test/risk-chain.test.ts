/**
 * The whole permission chain as index.ts builds it: the plugin's own default export runs on a fake OpenCode and every
 * `permission.evaluate` hook it registers is called in the order it was registered. Each check gives the other answer when two
 * neighbours change places: role policy, risk classes, guard, temp access, grants, advisor.
 * A temporary home: no models, no server, nothing of the person's.
 * Run: bun test/risk-chain.test.ts
 */
import { Effect, Stream } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { vouch } from "./typed-harness.js"
import { newestPrompt } from "../core/typed-ledger.js"
import { fileURLToPath } from "node:url"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
// homedir() is fixed when the process starts: the suite runs in a child whose home is temporary.
if (!process.env.APEX_RISK_CHAIN) {
  const root = mkdtempSync(join(tmpdir(), "apex-risk-chain-"))
  const env: Record<string, string | undefined> = { ...process.env, APEX_RISK_CHAIN: root, HOME: join(root, "home"), XDG_STATE_HOME: join(root, "state"), XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"), APEX_DAEMON_HOME: join(root, "apexd") }
  for (const name of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT"]) delete env[name]
  for (const dir of ["home", "state", "data", "config/opencode", "cache", "proj"]) mkdirSync(join(root, dir), { recursive: true })
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env, stdio: "inherit", timeout: 120_000 })
  rmSync(root, { recursive: true, force: true })
  process.exit(child.status ?? 1)
}
const base = process.env.APEX_RISK_CHAIN

const AGENT = await import(`${APEX}/core/advisor-agent.ts`)
const GRANTS = await import(`${APEX}/core/grants.ts`)
const FAIL = await import(`${APEX}/core/advisor-failover.ts`)
const PROC = await import(`${APEX}/core/plan-processes.ts`)
const MARK = await import(`${APEX}/core/risk-mark.ts`)
const TEMP = await import(`${APEX}/core/temp-access.ts`)
const ADVISOR = await import(`${APEX}/advisor.ts`)
const PLUGIN = (await import(`${APEX}/index.ts`)).default

let passed = 0
let failed = 0
const say = console.log
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    say(`  ✓ ${name}`)
  } else {
    failed++
    say(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail)?.slice(0, 600))
  }
}
const warned: string[] = []
console.warn = (...args: unknown[]) => void warned.push(args.join(" "))
console.log = () => {}

const project = join(base, "proj")
/** What apex's hooks may ask of OpenCode and this test does not care about: every call succeeds with nothing. */
const quiet = (path: string): any =>
  new Proxy(() => Effect.void, { get: (_target, key) => (typeof key === "symbol" || key === "then" ? undefined : quiet(`${path}.${String(key)}`)) })
const withQuiet = (path: string, known: Record<string, unknown>): any =>
  new Proxy(known, { get: (target, key) => (typeof key === "symbol" || key in target || key === "then" ? (target as any)[key] : quiet(`${path}.${String(key)}`)) })

interface Answer { decision: string; reason?: string; quote?: string }
/** What the person typed in Desktop: the advisor may allow a risky call only by quoting it (core/advisor-risk.ts). */
const ORDER = "vacía el fichero y sube la rama"
vouch("m1", ORDER)
const OFF = ["redact", "cred", "events", "extras", "agentRequest", "plan", "ui", "idleCompact", "memorySync", "endpoints", "browser", "automations", "machines", "fanout", "voice", "workbench", "tour", "usage"]

let hosts = 0
async function host(config: Record<string, unknown> = {}) {
  const root = `ses_chain${++hosts}`
  const hooks: ((event: any) => Effect.Effect<void>)[] = []
  const tools = new Map<string, any>()
  const prompts: string[] = []
  const others: [string, (event: any) => Effect.Effect<void>][] = []
  const on = (name: string, fn: any) => others.push([name, fn])
  const storage = new Map<string, unknown>()
  const state: { answer: Answer } = { answer: { decision: "allow" } }
  const { advisor, modules, ...rest } = config as any
  // The person's own file: the only place these settings count from.
  const options = {
    modules: { ...Object.fromEntries(OFF.map((id) => [id, false])), ...modules },
    maintenance: { stuck: { mode: "off" } },
    shell: { unbuffer: false },
    advisor: { timeoutMs: 2000, learn: { enabled: false }, hints: { enabled: false }, related: { enabled: false }, conversationContext: false, processContext: false, ...advisor },
    ...rest,
  }
  writeFileSync(join(base, "config", "opencode", "opencode.json"), JSON.stringify({ plugin: [["opencode-apex", options]] }))
  const session = ({ sessionID }: any) => Effect.sync(() => ({ id: sessionID, title: "t", projectID: `p${root}`, directory: project, location: { directory: project } }))
  const ctx = withQuiet("ctx", {
    app: { version: "2.7.0" },
    options,
    location: { directory: project, project: { id: `p${root}` } },
    permission: withQuiet("permission", { hook: (name: string, fn: any) => Effect.sync(() => void (name === "evaluate" && hooks.push(fn))) }),
    mcp: withQuiet("mcp", { transform: (fn: any) => Effect.sync(() => void fn(withQuiet("mcp.editor", { list: () => [["beeper", {}]] }))) }),
    tool: withQuiet("tool", { hook: (name: string, fn: any) => Effect.sync(() => void on(`tool.${name}`, fn)), transform: (fn: any) => Effect.sync(() => void fn(withQuiet("tool.editor", { add: (tool: any) => void tools.set(tool.name, tool) }))), list: () => Effect.succeed([]) }),
    agent: withQuiet("agent", { get: () => Effect.succeed(null), list: () => Effect.succeed([]) }),
    model: withQuiet("model", { list: () => Effect.succeed(null) }),
    event: withQuiet("event", { subscribe: () => Stream.empty }),
    storage: { get: (key: string) => Effect.sync(() => storage.get(key)), set: (key: string, value: unknown) => Effect.sync(() => void storage.set(key, value)) },
    session: withQuiet("session", {
      hook: (name: string, fn: any) => Effect.sync(() => void on(`session.${name}`, fn)),
      get: session,
      list: () => Effect.succeed([]),
      context: () => Effect.succeed([{ id: "m1", type: "user", text: ORDER }]),
      create: () => Effect.sync(() => ({ id: `ses_advisor_${root}` })),
      prompt: (input: any) =>
        Effect.sync(() => {
          prompts.push(input.text)
          const requestID = /req_[\w-]+/.exec(input.text)?.[0]
          if (requestID) void Effect.runPromise(tools.get(AGENT.ADVISOR_TOOL_NAME).execute({ requestID, quote: ORDER, ...state.answer })).catch(() => {})
        }),
    }),
  })
  let release: () => void = () => {}
  const open = new Promise<void>((done) => (release = done))
  let ready: () => void = () => {}
  const registered = new Promise<void>((done) => (ready = done))
  const running = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* PLUGIN.effect(ctx)
        ready()
        yield* Effect.promise(() => open)
      }) as Effect.Effect<void, never, never>,
    ),
  )
  await Promise.race([registered, running])
  let calls = 0
  return {
    hooks,
    prompts,
    /** Runs the other hooks of that name, as OpenCode does. */
    async fire(name: string, event: any) {
      for (const [at, fn] of others) if (at === name) await Effect.runPromise(fn(event))
    },
    storage,
    key: `project:p${root}`,
    root,
    answer: (answer: Answer) => void (state.answer = answer),
    call: async (agent: string, action: string, resources: string[], effect = "allow", extra: Record<string, unknown> = {}, prepare?: (event: any) => void) => {
      const event: any = { sessionID: root, agent, action, resources, effect, source: { type: "tool", messageID: "m", id: `call_${root}_${++calls}` }, ...extra }
      prepare?.(event)
      for (const hook of hooks) await Effect.runPromise(hook(event))
      return { ...event, mark: MARK.riskMarkOf(event) }
    },
    close: async () => {
      release()
      await running
    },
  }
}

const temp = TEMP.opencodeTempDir()
say("\n## The chain of index.ts")
{
  check("the home is a temporary one", homedir().startsWith(base), homedir())
  const h = await host({
    swarm: { autoAllow: true },
    risk: { classes: { credentials: "advisor" } },
    guard: { mode: "enforce", agents: { build: [{ action: "shell", resource: "rm -rf dist", effect: "allow" }, { action: "shell", resource: "rm -rf /keep", effect: "deny", reason: "not that one" }] } },
  })
  check("index.ts registers the whole chain", h.hooks.length >= 6, { hooks: h.hooks.length, warned })
  h.answer({ decision: "allow" })

  const lane = await h.call("explore", "shell", ["git push --force"])
  check("role policy, then classes: the lane's deny is not turned into an ask", lane.effect === "deny" && /apex\.swarm/.test(lane.message) && lane.mark === undefined && h.prompts.length === 0, lane)
  h.answer({ decision: "defer" })
  const lifted = await h.call("explore", "shell", ["cat .env"], "ask")
  const raised = await h.call("explore", "shell", ["cat .env"], "allow")
  check("role policy, then classes: what the lane lifts, a class raises again", lifted.effect === "ask" && lifted.mark?.id === "credentials" && raised.mark?.id === "credentials", { lifted, raised })

  const before = h.prompts.length
  const guardAllow = await h.call("build", "shell", ["rm -rf dist"])
  check("classes, then guard: a guard rule of the person has the last word on the class's ask", guardAllow.effect === "allow" && guardAllow.mark?.id === "destructive-shell" && h.prompts.length === before, guardAllow)
  const guardDeny = await h.call("build", "shell", ["rm -rf /keep"])
  check("…and its deny too, before the advisor", guardDeny.effect === "deny" && /not that one/.test(guardDeny.message) && h.prompts.length === before, guardDeny)

  const tmp = await h.call("build", "external_directory", [`${temp}/x/.ssh/*`])
  check("classes, then temp access: OpenCode's temp dir is lifted after the class asked, before the advisor", tmp.effect === "allow" && tmp.mark?.id === "credentials" && h.prompts.length === before, tmp)

  const now = Date.now()
  const file = GRANTS.grantsFile(h.key)
  GRANTS.mutateGrantFile(file, h.key, (list: any[]) => [...list, { id: "g1", action: "shell", pattern: "truncate -s 0 mine", source: "user", createdAt: now, lastUsedAt: now, expiresAt: now + 1e9, hits: 0 }], now)
  const asked = h.prompts.length
  const granted = await h.call("build", "shell", ["truncate -s 0 mine"])
  check("classes, then grants, then advisor: the person's grant answers and the advisor is not asked", granted.effect === "allow" && granted.mark?.id === "destructive-shell" && h.prompts.length === asked, granted)

  h.answer({ decision: "allow" })
  const judged = await h.call("build", "shell", ["truncate -s 0 other"])
  check("what nothing covers reaches the advisor, with the class", judged.effect === "allow" && h.prompts.length === asked + 1 && h.prompts.at(-1)!.includes("Risk class destructive-shell"), { judged, prompts: h.prompts.length - asked })
  h.answer({ decision: "defer", reason: "ask them" })
  const deferred = await h.call("build", "shell", ["truncate -s 0 third"])
  check("and the person when it defers", deferred.effect === "ask" && /ask them/.test(deferred.message))

  await h.fire("session.prompt", { sessionID: h.root, messageID: "msg_wired", prompt: { text: "sigue" } })
  check("index.ts registers the ledger of typed messages", newestPrompt(h.root)?.messageID === "msg_wired")
  const url = "http://localhost:4096/"
  const click = () => h.call("build", "browse_click", ["*"], "allow", { metadata: { input: { uid: "e1" } } })
  const elsewhere = await click()
  await h.fire("tool.execute.after", { sessionID: h.root, tool: "browse_navigate", input: { url }, status: "completed", result: { content: "ok" } })
  const onPage = await click()
  check("… and follows the browser to OpenCode's own page", elsewhere.effect === "allow" && onPage.mark?.id === "opencode-api", [elsewhere, onPage])
  await h.close()
}

say("\n## advisor.evaluate \"all\": a deny is final")
{
  const h = await host({
    advisor: { evaluate: "all", actions: [] },
    guard: { mode: "enforce", agents: { build: [{ action: "shell", resource: "rm -rf /keep", effect: "deny", reason: "not that one" }] } },
  })
  h.answer({ decision: "allow" })
  const fresh = await h.call("build", "shell", ["rm -rf /keep"])
  check("the guard's deny stays, with its message, and the model is not asked", h.prompts.length === 0 && fresh.effect === "deny" && /not that one/.test(fresh.message), { fresh, prompts: h.prompts.length })
  for (const decisive of [true, false]) {
    const denied: any = { effect: "deny", message: "theirs" }
    ADVISOR.applyDecision(denied, "allow", "fine", decisive)
    check(`and an advisor allow could not lift it (decisive ${decisive})`, denied.effect === "deny" && denied.message === "theirs")
  }
  check("and it makes no grant", GRANTS.readGrantFile(GRANTS.grantsFile(h.key)).grants.length === 0)
  const other = await h.call("build", "shell", ["ls"])
  check("(the advisor is asked about every call here, so the test can fail)", h.prompts.length === 1 && other.effect === "allow")
  await h.close()
}

for (const incoming of ["allow", "ask"]) {
  say(`\n## \`person\`: nothing but the person's own exact grant answers (a call that arrives as ${incoming})`)
  const h = await host({
    risk: { classes: { "destructive-shell": "person", "outside-project": "person", "upload-exfil": "person", credentials: "person" } },
    grants: { allow: [{ action: "shell", pattern: "truncate -s 0 listed" }, { action: "external_directory", pattern: "/srv/listed/*" }] },
  })
  h.answer({ decision: "allow" })
  const now = Date.now()
  const grant = (id: string, action: string, pattern: string, source: string, more = {}) => ({ id, action, pattern, source, createdAt: now, lastUsedAt: now, expiresAt: now + 1e9, hits: 0, ...more })
  const file = GRANTS.grantsFile(h.key)
  GRANTS.mutateGrantFile(file, h.key, () => [
    grant("a", "shell", "truncate -s 0 advised", "advisor"),
    grant("e", "external_directory", "/srv/advised/*", "advisor"),
    grant("b", "shell", "truncate -s 0 mine", "user"),
    grant("c", "external_directory", "/srv/tree/*", "user"),
    grant("d", "webfetch", "https://e.example/*", "user", { methods: ["POST"] }),
  ], now)
  const effect = async (action: string, resource: string | string[], metadata?: Record<string, unknown>) => (await h.call("build", action, [resource].flat(), incoming, metadata ? { metadata } : {})).effect
  check("a stored grant of the advisor does not", (await effect("shell", "truncate -s 0 advised")) === "ask" && (await effect("external_directory", "/srv/advised/*")) === "ask")
  check("the profile (`grants.allow`) does not", (await effect("shell", "truncate -s 0 listed")) === "ask" && (await effect("external_directory", "/srv/listed/*")) === "ask")
  check("the person's grant for this very command does", (await effect("shell", "truncate -s 0 mine")) === "allow")
  check("…and for this very folder, not for one inside it, alone or together", (await effect("external_directory", "/srv/tree/*")) === "allow" && (await effect("external_directory", "/srv/tree/sub/*")) === "ask" && (await effect("external_directory", ["/srv/tree/*", "/srv/tree/sub/*"])) === "ask")
  check("a grant for the whole site does not cover one address", (await effect("webfetch", "https://e.example/a", { method: "POST", url: "https://e.example/a" })) === "ask")
  check("temp access does not", (await effect("external_directory", `${temp}/x/.ssh/*`)) === "ask" && (await effect("external_directory", `${temp}/x/*`)) === "allow")
  check("what nothing covers stays an ask, and the advisor is never asked", (await effect("shell", "truncate -s 0 uncovered")) === "ask" && h.prompts.length === 0)
  await h.close()

  const g = await host({ grants: { allow: [{ action: "shell", pattern: "truncate -s 0 listed" }] } })
  g.answer({ decision: "defer" })
  const gfile = GRANTS.grantsFile(g.key)
  GRANTS.mutateGrantFile(gfile, g.key, () => [grant("a", "shell", "truncate -s 0 advised", "advisor"), grant("e", "external_directory", "/srv/advised/*", "advisor"), grant("c", "external_directory", "/srv/tree/*", "user")], now)
  const other = async (action: string, resource: string) => (await g.call("build", action, [resource], incoming)).effect
  check("(with `advisor` the same grants and profile do answer, so the test can fail)", (await other("external_directory", "/srv/advised/*")) === "allow" && (await other("shell", "truncate -s 0 listed")) === "allow" && (await other("external_directory", "/srv/tree/sub/*")) === "allow")
  check("the advisor's grant for a call that needs the person's words answers in no mode", (await other("shell", "truncate -s 0 advised")) === "ask")
  await g.close()
}

say("\n## An allow for what goes out or reads secrets is for one call")
{
  const h = await host({ risk: { classes: { "publish-push": "advisor", deploy: "advisor", "upload-exfil": "advisor", credentials: "advisor", "external-messaging": "advisor" } } })
  const stored = () => GRANTS.readGrantFile(GRANTS.grantsFile(h.key)).grants.map((grant: any) => grant.pattern)
  h.answer({ decision: "allow" })
  const outward: [string, string[], Record<string, unknown>?][] = [
    ["shell", ["cargo publish"]],
    ["shell", ["kubectl apply -f x"]],
    ["shell", ["scp a host:b"]],
    ["shell", ["gh auth token"]],
    ["shell", ["gh issue comment 3 -b hi"]],
    ["shell", ["truncate -s 0 both", "cargo publish -p both"]],
  ]
  for (const incoming of ["allow", "ask"]) {
    for (const [action, resources] of outward) {
      const before = h.prompts.length
      const [first, second] = [await h.call("build", action, resources, incoming), await h.call("build", action, resources, incoming)]
      check(`${resources.join(" ; ")} (arrives as ${incoming}): allowed, judged each time, nothing stored`, first.effect === "allow" && second.effect === "allow" && h.prompts.length === before + 2 && stored().length === 0, { first, second, prompts: h.prompts.length - before, stored: stored() })
    }
  }
  check("nor is any of them in the cache of verdicts", h.storage.get("apex:advisor:cache") === undefined, h.storage.get("apex:advisor:cache"))
  const now = Date.now()
  const grant = (pattern: string, source: string) => ({ id: pattern, action: "shell", pattern, source, createdAt: now, lastUsedAt: now, expiresAt: now + 1e9, hits: 0 })
  const file = GRANTS.grantsFile(h.key)
  GRANTS.mutateGrantFile(file, h.key, () => [grant("cargo publish -p earlier", "advisor"), grant("cargo publish -p mine", "user")], now)
  const before = h.prompts.length
  await h.call("build", "shell", ["cargo publish -p earlier"])
  check("a grant the advisor made before the class was on does not answer", h.prompts.length === before + 1)
  const mine = await h.call("build", "shell", ["cargo publish -p mine"])
  check("the person's does", mine.effect === "allow" && h.prompts.length === before + 1)
  await h.call("build", "external_directory", ["/srv/alone/*"])
  await h.call("build", "external_directory", ["/srv/alone/*"])
  check("(another class is still remembered, so the test can fail)", h.storage.get("apex:advisor:cache") !== undefined && h.prompts.length === before + 2 && stored().includes("/srv/alone/*"), stored())
  await h.close()
}

say("\n## A throw in the classes' hook does not cut the chain")
{
  const h = await host({ guard: { mode: "enforce", agents: { build: [{ action: "shell", resource: "rm -rf /keep", effect: "deny", reason: "not that one" }] } } })
  h.answer({ decision: "defer" })
  /** The class reads `message` once it has raised the call: that read throws, the first time only. */
  const broken = (event: any) => {
    let message: string | undefined
    let reads = 0
    Object.defineProperty(event, "message", { enumerable: true, get: () => { if (reads++ === 0) throw new Error("boom"); return message }, set: (value) => void (message = value) })
  }
  const denied = await h.call("build", "shell", ["rm -rf /keep"], "allow", {}, broken).catch((error: unknown) => ({ effect: String(error), message: "", mark: undefined }))
  check("the guard behind it still denies", denied.effect === "deny" && /not that one/.test(denied.message), denied)
  const asked = await h.call("build", "shell", ["rm -rf x"], "allow", {}, broken).catch((error: unknown) => ({ effect: String(error), mark: undefined }))
  check("and what nobody denies still asks, with its class", asked.effect === "ask" && asked.mark?.id === "destructive-shell", asked)
  await h.close()
}

say("\n## The guard lets a task stop its own process, except in a class of the person")
{
  const own = spawn("sleep", ["300"], { stdio: "ignore" })
  try {
    const pid = own.pid!
    for (const [route, expected] of [["advisor", "allow"], ["person", "ask"]] as const) {
      const h = await host({ risk: { classes: { "destructive-shell": route } }, guard: { mode: "enforce", agents: { build: [{ action: "shell", resource: "rm -rf dist", effect: "allow" }] } } })
      h.answer({ decision: "defer" })
      PROC.linkSession(h.root, h.root)
      PROC.recordProcess(h.root, { pid, head: "sleep 300", sessionID: h.root, startedAt: Date.now(), ports: [], identity: PROC.processIdentity(pid) })
      check("(and belongs to the task)", PROC.ownedPIDs(h.root).has(pid))
      for (const incoming of ["allow", "ask"]) {
        const stop = await h.call("build", "shell", [`kill ${pid}`], incoming)
        check(`\`${route}\`, arrives as ${incoming}: ${expected}, without the advisor`, stop.effect === expected && h.prompts.length === 0, { stop, prompts: h.prompts.length })
      }
      check(`\`${route}\`: an allow the person wrote in guard.agents is their answer`, (await h.call("build", "shell", ["rm -rf dist"])).effect === "allow" && h.prompts.length === 0)
      await h.close()
    }
  } finally {
    own.kill("SIGKILL")
  }
}

say("\n## With the swarm, the guard and the advisor off")
{
  const h = await host({ modules: { swarm: false, guard: false, advisor: false } })
  const alone = await h.call("repo-agent", "shell", ["rm -rf x"])
  check("the classes still ask, for any agent", alone.effect === "ask" && alone.mark?.id === "destructive-shell", alone)
  const locked = await h.call("apex-advisor", "shell", ["rm -rf x"])
  check("the agents the classes leave out are denied by their lock", locked.effect === "deny", locked)
  await h.close()
}

say("\n## A muted advisor leaves the ask")
{
  const h = await host()
  h.answer({ decision: "allow" })
  FAIL.muteAdvisorFor(h.root)
  const muted = await h.call("build", "shell", ["rm -rf x"])
  check("the person decides, the advisor is not asked", muted.effect === "ask" && muted.mark?.id === "destructive-shell" && h.prompts.length === 0, { muted, prompts: h.prompts.length })
  await h.close()
}

say(`\n${passed} ok, ${failed} failed`)
process.exit(failed ? 1 : 0)
